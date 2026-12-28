//! wgpu_shim.c → wgpu crate port.
//!
//! Every `wgpu_shim_*` export from the C shim is reproduced with an identical
//! signature. Handles are opaque `*mut c_void` over `Box<T>` of the wgpu API
//! object (all wgpu objects are Arc-backed Clones, so holding extra clones for
//! polling is safe). Where the wgpu crate consumes/moves objects the C API
//! did not (`CommandEncoder::finish(self)`, pass `end` = drop), the boxed
//! handle wraps `Option<T>` so `release_*` stays safe after the move.
//!
//! Async APIs (requestAdapter/requestDevice/mapAsync/popErrorScope/
//! onSubmittedWorkDone) preserve the C shim's synchronous behavior: register
//! the callback, then pump `Instance::poll_all` / `Device::poll` until it
//! fires — the JS caller never sees a future.
//!
//! Flat-array wire layouts (bind group entries, color attachments, vertex
//! buffers, …) match wgpu_shim.c byte-for-byte; see the comments above each
//! parser.

mod enums;
mod validate;
mod vello;

use wgpu::wgc;

use std::cell::RefCell;
use std::collections::{HashMap, HashSet};
use std::ffi::{c_char, c_void, CStr};
use std::future::Future;
use std::ptr;
use std::sync::atomic::{AtomicI32, AtomicU64, Ordering};
use std::sync::{mpsc, LazyLock, Mutex};
use std::task::{Context, Poll, RawWaker, RawWakerVTable, Waker};
use wgpu::*;

type Handle = *mut c_void;

fn boxed<T>(v: T) -> Handle {
    Box::into_raw(Box::new(v)) as Handle
}

unsafe fn obj<'a, T>(p: Handle) -> &'a T {
    &*(p as *const T)
}

unsafe fn obj_mut<'a, T>(p: Handle) -> &'a mut T {
    &mut *(p as *mut T)
}

unsafe fn release<T>(p: Handle) {
    if !p.is_null() {
        drop(Box::from_raw(p as *mut T));
    }
}

unsafe fn cstr(p: *const c_char) -> String {
    if p.is_null() {
        String::new()
    } else {
        CStr::from_ptr(p).to_string_lossy().into_owned()
    }
}

/// Null-tolerant slice view — `from_raw_parts` is UB on a null pointer even
/// at len 0, and JS callers legitimately pass null for empty flat arrays.
unsafe fn flat<'a, T>(p: *const T, n: usize) -> &'a [T] {
    if p.is_null() {
        &[]
    } else {
        std::slice::from_raw_parts(p, n)
    }
}

unsafe fn read_ptr(lo_hi: &[u32]) -> Handle {
    ((lo_hi[1] as u64) << 32 | lo_hi[0] as u64) as Handle
}

const WHOLE_SIZE: u64 = u64::MAX;

// ── Global state ──
// Replaces the C shim's bare statics (g_instance, g_lost_device, the single-
// slot g_map_complete / g_pending_adapter races) with Mutex-guarded slots.

/// All live instances, keyed by their boxed handle address. pump() drives
/// every one — a second instance (specs, bespoke harnesses, anything that
/// calls installGPU off the main thread) must not steal the pump from the
/// instance whose devices still have pending callbacks, which a single
/// Option<Instance> slot would silently do.
static G_INSTANCES: LazyLock<Mutex<Vec<(usize, Instance)>>> =
    LazyLock::new(|| Mutex::new(Vec::new()));
static G_DEVICE: Mutex<Option<Device>> = Mutex::new(None);
/// Process-wide allocator override for subsequently created devices:
/// -1 = follow DOWNDRAFT_GPU_MEMORY_HINTS/default, 0 = MemoryUsage,
/// 1 = Performance. JS uses wgpu_shim_set_memory_hints to carry the
/// resolved gpu.memoryHints policy (config or env override) into device creation.
static G_MEMORY_HINTS_OVERRIDE: AtomicI32 = AtomicI32::new(-1);
/// SurfaceTexture stashed between getCurrentTexture → present, keyed by the
/// surface handle value. Mirrors the C model where wgpuSurfacePresent works
/// on "whatever the last get_current_texture acquired".
static G_SURFACE_TEXTURES: LazyLock<Mutex<HashMap<usize, SurfaceTexture>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));
/// Surfaces whose configure() completed without panicking. wgpu panics
/// inside get_current_texture when the surface was never configured (or a
/// configure attempt itself panicked) — ffi! catches the unwind but the
/// panic hook still prints a scary record per frame. Gating the call here
/// turns that case into a plain SURFACE_TEX_ERROR status the JS side
/// already handles as a skipped frame.
static G_CONFIGURED_SURFACES: LazyLock<Mutex<HashSet<usize>>> =
    LazyLock::new(|| Mutex::new(HashSet::new()));
/// Queue each configured surface presents on, keyed by surface handle.
/// wgpu 30 moved present() off SurfaceTexture onto Queue, but the FFI's
/// surface_present only receives the surface — recorded at configure time.
static G_SURFACE_QUEUES: LazyLock<Mutex<HashMap<usize, Queue>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));
/// Live surface handles, inserted by [`create_surface_for_window`] and
/// removed by wgpu_shim_release_surface. The JS side duplicates a surface
/// handle across the window, canvas, and canvas-context objects, so
/// teardown can free the Box while a stale copy still issues FFI calls —
/// dereferencing one of those used to SEGV inside wgpu
/// (Surface::configure's first field load). Every entry point that
/// dereferences a surface handle checks membership first, and release
/// refuses a second free.
static G_LIVE_SURFACES: LazyLock<Mutex<HashSet<usize>>> =
    LazyLock::new(|| Mutex::new(HashSet::new()));

fn surface_is_live(h: Handle) -> bool {
    !h.is_null() && G_LIVE_SURFACES.lock().unwrap().contains(&(h as usize))
}

/// Live ShimDevice handles — minted in finish_device_request, removed by
/// wgpu_shim_release_device. The JS pipeline-cache exit flush (and any other
/// late teardown call) can fire after the ShimDevice box was freed —
/// obj::<ShimDevice> on the stale handle used to read a dropped
/// Option<PipelineCache> and panic inside wgpu-core's registry `get` when
/// get_data looked the id back up. Membership is checked by the
/// pipeline-cache exports and by release (which refuses a second free);
/// the wider device-deref surface still trusts callers — the leak-on-
/// destroy path in WgpuDevice.destroy() exists precisely because guarding
/// every device entry point is the larger design change.
static G_LIVE_DEVICES: LazyLock<Mutex<HashSet<usize>>> =
    LazyLock::new(|| Mutex::new(HashSet::new()));

fn device_is_live(h: Handle) -> bool {
    !h.is_null() && G_LIVE_DEVICES.lock().unwrap().contains(&(h as usize))
}

thread_local! {
    /// ErrorScopeGuard is !Send (per-thread by design in wgpu) — scopes are
    /// stored per device handle, on the calling thread. All FFI callers are
    /// the JS main thread.
    static ERROR_SCOPES: RefCell<HashMap<usize, Vec<ErrorScopeGuard>>> =
        RefCell::new(HashMap::new());
}

/// Per-device lost-state, filled by the device-lost callback.
struct ShimDevice {
    device: Device,
    queue: Queue,
    /// The adapter this device came from — surface configure needs it to
    /// clamp requested usages/formats against real surface capabilities.
    adapter: Adapter,
    lost: std::sync::Arc<Mutex<Option<(u32, String)>>>,
    /// wgpu persistent pipeline cache, attached by
    /// wgpu_shim_pipeline_cache_init — consulted by every pipeline create
    /// (sync and async) via `RenderPipelineDescriptor::cache`.
    pipeline_cache: Mutex<Option<PipelineCache>>,
}

/// CommandEncoder boxed as Option so `finish(self)` can take it; a finished
/// (None) encoder release is then a no-op — same as the C refcount model.
struct ShimEncoder(Option<CommandEncoder>);
/// CommandBuffer is !Clone and `Queue::submit` consumes it — the Option is
/// taken on submit so `release_command_buffer` stays safe afterwards.
struct ShimCommandBuffer(Option<CommandBuffer>);
struct ShimQuerySet(Option<QuerySet>);
struct ShimRenderPass(Option<RenderPass<'static>>);
struct ShimComputePass(Option<ComputePass<'static>>);

// ── Synchronous pump ──

fn noop_waker() -> Waker {
    unsafe fn clone(_: *const ()) -> RawWaker {
        RawWaker::new(ptr::null(), &VTABLE)
    }
    unsafe fn noop(_: *const ()) {}
    static VTABLE: RawWakerVTable = RawWakerVTable::new(clone, noop, noop, noop);
    unsafe { Waker::from_raw(RawWaker::new(ptr::null(), &VTABLE)) }
}

/// Drive all device work in the instance once. `force_wait` blocks until a
/// callback fires — used inside poll loops where a callback is known pending.
fn pump(wait: bool) {
    let insts = G_INSTANCES.lock().unwrap().clone();
    if !insts.is_empty() {
        // wait=true is only meaningful with a single live instance — a
        // blocking poll on the wrong instance could wedge on a callback that
        // lives on another. All callers currently pass false; degrade wait
        // to a non-blocking sweep when several instances are registered.
        let blocking = wait && insts.len() == 1;
        for (_, i) in &insts {
            i.poll_all(blocking);
        }
        report_tick(&insts);
        return;
    }
    let dev = G_DEVICE.lock().unwrap().clone();
    if let Some(d) = dev {
        let _ = d.poll(if wait {
            PollType::wait_indefinitely()
        } else {
            PollType::Poll
        });
    }
}

/// DD_WGPU_REPORT=<n>: every n pump() calls, dump wgpu registry occupancy —
/// num_allocated (id high-water), kept (live), vacant — so runaway index
/// spaces are visible without a debugger.
static PUMP_TICKS: AtomicU64 = AtomicU64::new(0);
fn report_tick(insts: &[(usize, Instance)]) {
    let every: u64 = match std::env::var("DD_WGPU_REPORT") {
        Ok(v) => v.parse().unwrap_or(0),
        Err(_) => return,
    };
    if every == 0 || PUMP_TICKS.fetch_add(1, Ordering::Relaxed) % every != 0 {
        return;
    }
    for (_, i) in insts {
        let Some(rep) = i.generate_report() else {
            continue;
        };
        let h = rep.hub_report();
        let f = |r: &wgc::registry::RegistryReport| {
            format!(
                "{}/{}/{}",
                r.num_allocated, r.num_kept_from_user, r.num_released_from_user
            )
        };
        downdraft_native_log::dd_log!(debug, "gpu-report",
            "surfaces={} textures={} views={} bindgroups={} cmdbuf={} buffers={} devices={} queues={}",
            f(&rep.surfaces), f(&h.textures), f(&h.texture_views), f(&h.bind_groups),
            f(&h.command_buffers), f(&h.buffers), f(&h.devices), f(&h.queues),
        );
    }
}

/// block_on equivalent that pumps the GPU stack while the future is pending.
/// wgpu-native resolves request_adapter/request_device internally on poll —
/// the spin never hangs because the callback is already queued. Bounded like
/// [`pump_until`]: a future that never resolves (device lost, hung queue)
/// returns None after the timeout so the caller fails instead of wedging
/// the JS thread at 100% CPU.
fn block_on_gpu<F: Future>(fut: F) -> Option<F::Output> {
    let mut fut = std::pin::pin!(fut);
    let waker = noop_waker();
    let mut cx = Context::from_waker(&waker);
    let start = std::time::Instant::now();
    let mut warned = false;
    loop {
        if let Poll::Ready(v) = fut.as_mut().poll(&mut cx) {
            return Some(v);
        }
        pump(false);
        let elapsed = start.elapsed();
        if !warned && elapsed > std::time::Duration::from_secs(2) {
            warned = true;
            downdraft_native_log::dd_log!(
                warn,
                "gpu",
                "GPU future not resolving after 2s — device hung or callback dropped"
            );
        }
        if elapsed > std::time::Duration::from_secs(15) {
            downdraft_native_log::dd_log!(
                error,
                "gpu",
                "block_on_gpu timed out after 15s — returning failure to caller"
            );
            return None;
        }
        // Same pacing as pump_until — spin fast for µs-scale resolves, then
        // 1ms sleeps so a genuinely-hung wait doesn't pin a core.
        if elapsed < std::time::Duration::from_millis(50) {
            std::thread::yield_now();
        } else {
            std::thread::sleep(std::time::Duration::from_millis(1));
        }
    }
}

/// Pump until `rx` delivers — used after registering map_async / pop_error /
/// on_submitted_work_done callbacks. Mirrors the C shim's
/// `while (!done) wgpuInstanceProcessEvents()` spin — but bounded: a callback
/// that never arrives (device lost, hung queue) would otherwise wedge the JS
/// thread at 100% CPU with the event loop, HTTP servers, and signal handlers
/// all starved. After the timeout we return None so the caller fails instead.
fn pump_until<T>(rx: &std::sync::mpsc::Receiver<T>) -> Option<T> {
    let start = std::time::Instant::now();
    let mut warned = false;
    loop {
        if let Ok(v) = rx.try_recv() {
            return Some(v);
        }
        pump(false);
        let elapsed = start.elapsed();
        if !warned && elapsed > std::time::Duration::from_secs(2) {
            warned = true;
            downdraft_native_log::dd_log!(
                warn,
                "gpu",
                "GPU callback not delivered after 2s — device may be lost or the queue hung"
            );
        }
        if elapsed > std::time::Duration::from_secs(15) {
            downdraft_native_log::dd_log!(
                error,
                "gpu",
                "pump_until timed out after 15s — returning failure to caller"
            );
            return None;
        }
        // Spin fast at first (maps normally complete in µs), then fall back to
        // a 1ms sleep so a genuinely-hung wait doesn't pin a core forever.
        if elapsed < std::time::Duration::from_millis(50) {
            std::thread::yield_now();
        } else {
            std::thread::sleep(std::time::Duration::from_millis(1));
        }
    }
}

// ── Uncaptured-error dedup (matches C ring of 64) ──

static ERROR_DEDUP: LazyLock<Mutex<HashSet<u64>>> = LazyLock::new(|| Mutex::new(HashSet::new()));

fn log_uncaptured(err: Error) {
    let msg = err.to_string();
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    std::hash::Hash::hash(&msg, &mut hasher);
    let h = std::hash::Hasher::finish(&hasher);
    let mut seen = ERROR_DEDUP.lock().unwrap();
    if seen.len() >= 64 {
        seen.clear();
    }
    if seen.insert(h) {
        downdraft_native_log::dd_log!(error, "gpu", "uncaptured error: {msg}");
    }
}

// ── Instance / adapter / device ──

/// Map a backend selector to a wgpu Backends set — 0 keeps the default
/// (all compiled-in backends, narrowed by WGPU_BACKEND when set). Used by
/// DOWNDRAFT_GPU_BACKEND / the per-app gpu.backend setting to try alternate
/// drivers when the default pick is unstable (e.g. a crashy Vulkan wrapper).
fn backend_selector(id: i32) -> Option<Backends> {
    match id {
        1 => Some(Backends::VULKAN),
        2 => Some(Backends::GL),
        3 => Some(Backends::METAL),
        4 => Some(Backends::DX12),
        _ => None,
    }
}

// ── Wayland output-GPU detection (Linux hybrid graphics) ──
//
// KWin and other Wayland compositors can fail to import dmabufs produced by
// a GPU other than the one driving the session's outputs. wgpu's power
// preference is only a device-class sort — it does not know which DRM card
// owns the connected connectors — so on hybrid AMD/NVIDIA hosts a nominal
// low-power (or badly ordered) pick can present once, poison the Wayland
// connection with "importing the supplied dmabufs failed", and leave every
// later surface capability query empty. sysfs tells us which PCI device
// drives the connected outputs. The surface-aware adapter path below uses
// that exact vendor/device pair for low-power/default requests, and for
// high-performance requests when the output adapter is itself discrete;
// dGPU rendering behind an iGPU compositor is valid PRIME offload and is
// never downgraded by this override.

#[cfg(target_os = "linux")]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct DrmCardProbe {
    vendor: u32,
    device: u32,
    connected_output: bool,
}

/// Pick the single unambiguous GPU model driving every connected output.
/// Returns None when no output is connected, outputs span multiple cards, or
/// another card of the same model exists (vendor+device can't disambiguate
/// identical adapters in wgpu's AdapterInfo).
#[cfg(target_os = "linux")]
fn single_output_gpu_model(cards: &[DrmCardProbe]) -> Option<(u32, u32)> {
    let outputs: Vec<DrmCardProbe> = cards
        .iter()
        .copied()
        .filter(|c| c.connected_output)
        .collect();
    if outputs.len() != 1 {
        return None;
    }
    let out = outputs[0];
    let duplicate_model = cards
        .iter()
        .any(|c| !c.connected_output && c.vendor == out.vendor && c.device == out.device);
    (!duplicate_model).then_some((out.vendor, out.device))
}

/// Whether the output-GPU override may win for this adapter. Low-power and
/// unordered requests always follow the output (they would otherwise prefer
/// the iGPU even on a dGPU-composited desktop). High-performance requests
/// follow only another discrete GPU — never demote valid PRIME offload back
/// onto an integrated output adapter.
#[cfg(target_os = "linux")]
fn follow_output_adapter(preference: PowerPreference, device_type: DeviceType) -> bool {
    !matches!(preference, PowerPreference::HighPerformance)
        || device_type == DeviceType::DiscreteGpu
}

#[cfg(target_os = "linux")]
fn read_hex_id(path: &std::path::Path) -> Option<u32> {
    let s = std::fs::read_to_string(path).ok()?;
    u32::from_str_radix(s.trim().trim_start_matches("0x"), 16).ok()
}

/// Probe /sys/class/drm for PCI cards and whether at least one of their
/// connectors is connected. Writeback connectors never report connected, so
/// they naturally don't count as displays.
#[cfg(target_os = "linux")]
fn probe_drm_cards() -> Vec<DrmCardProbe> {
    let mut out = Vec::new();
    let Ok(entries) = std::fs::read_dir("/sys/class/drm") else {
        return out;
    };
    for entry in entries.flatten() {
        let name = entry.file_name();
        let name = name.to_string_lossy();
        if !name.starts_with("card") || !name[4..].chars().all(|c| c.is_ascii_digit()) {
            continue;
        }
        let card = entry.path();
        let device_dir = card.join("device");
        let (Some(vendor), Some(device)) = (
            read_hex_id(&device_dir.join("vendor")),
            read_hex_id(&device_dir.join("device")),
        ) else {
            continue;
        };
        let connected_output = std::fs::read_dir(&card).is_ok_and(|connectors| {
            connectors.flatten().any(|connector| {
                std::fs::read_to_string(connector.path().join("status"))
                    .is_ok_and(|status| status.trim() == "connected")
            })
        });
        out.push(DrmCardProbe {
            vendor,
            device,
            connected_output,
        });
    }
    out
}

/// The compositor GPU model for a native Wayland session, when sysfs makes it
/// unambiguous. An explicit X11 winit backend opt-out disables the override —
/// the cross-GPU dmabuf import failure is specific to direct Wayland
/// presentation.
#[cfg(target_os = "linux")]
fn wayland_output_gpu_model() -> Option<(u32, u32)> {
    if std::env::var_os("WAYLAND_DISPLAY").is_none() {
        return None;
    }
    if std::env::var("WINIT_UNIX_BACKEND").is_ok_and(|v| v.eq_ignore_ascii_case("x11")) {
        return None;
    }
    single_output_gpu_model(&probe_drm_cards())
}

/// ICD base names for a PCI vendor id — the same names the sysfs filter
/// below uses. Unknown vendors return None (never make a narrowing decision
/// for hardware the filter doesn't understand).
#[cfg(target_os = "linux")]
fn icds_for_pci_vendor(vendor: u32) -> Option<&'static [&'static str]> {
    Some(match vendor {
        0x10de => &["nvidia_icd"],
        0x1002 => &["radeon_icd"],
        0x8086 => &["intel_icd", "intel_hasvk_icd"],
        _ => return None,
    })
}

#[cfg(all(test, target_os = "linux"))]
mod output_gpu_tests {
    use super::{follow_output_adapter, single_output_gpu_model, DrmCardProbe};
    use wgpu::{DeviceType, PowerPreference};

    fn card(vendor: u32, device: u32, connected_output: bool) -> DrmCardProbe {
        DrmCardProbe {
            vendor,
            device,
            connected_output,
        }
    }

    #[test]
    fn single_connected_output_card_wins() {
        let cards = [card(0x1002, 0x13c0, false), card(0x10de, 0x2204, true)];
        assert_eq!(single_output_gpu_model(&cards), Some((0x10de, 0x2204)));
    }

    #[test]
    fn outputs_spanning_cards_are_ambiguous() {
        let cards = [card(0x1002, 0x13c0, true), card(0x10de, 0x2204, true)];
        assert_eq!(single_output_gpu_model(&cards), None);
    }

    #[test]
    fn duplicate_output_model_is_ambiguous() {
        let cards = [
            card(0x10de, 0x2204, false),
            card(0x10de, 0x2204, true),
            card(0x1002, 0x13c0, false),
        ];
        assert_eq!(single_output_gpu_model(&cards), None);
    }

    #[test]
    fn high_performance_never_downgrades_to_an_integrated_output_gpu() {
        assert!(!follow_output_adapter(
            PowerPreference::HighPerformance,
            DeviceType::IntegratedGpu
        ));
        assert!(follow_output_adapter(
            PowerPreference::HighPerformance,
            DeviceType::DiscreteGpu
        ));
        assert!(follow_output_adapter(
            PowerPreference::LowPower,
            DeviceType::IntegratedGpu
        ));
        assert!(follow_output_adapter(
            PowerPreference::None,
            DeviceType::IntegratedGpu
        ));
    }
}

/// Host-pinned ICD allowlist — the JS side sets this before instance
/// creation when a persisted adapter identity lets it skip enumerating ICDs
/// for vendors that lost last boot (each probe dlopens the driver; mesa ICDs
/// pull in a ~40MB libLLVM). A NULL/empty pointer clears it. An allowlist
/// that would empty the detected set is ignored — the pinned hardware is
/// gone and starving every adapter is never the right answer.
#[cfg(target_os = "linux")]
static ICD_ALLOWLIST: LazyLock<Mutex<Option<Vec<String>>>> = LazyLock::new(|| Mutex::new(None));

/// Set the ICD allowlist applied by the next `apply_vulkan_icd_filter` call —
/// a ':'-separated list of ICD base names ("nvidia_icd:radeon_icd"). NULL or
/// empty clears it. Not a per-instance concept: the filter consumes whatever
/// is set at vkCreateInstance time, so the host installs/clears it around
/// instance creation.
#[no_mangle]
pub extern "C" fn wgpu_shim_set_icd_allowlist(ptr: *const u8, len: usize) {
    ffi!((), {
        #[cfg(target_os = "linux")]
        {
            let parsed = if ptr.is_null() || len == 0 {
                None
            } else {
                let bytes = unsafe { std::slice::from_raw_parts(ptr, len) };
                std::str::from_utf8(bytes).ok().map(|s| {
                    s.split(':')
                        .map(str::trim)
                        .filter(|n| !n.is_empty())
                        .map(String::from)
                        .collect::<Vec<_>>()
                })
            };
            if let Ok(mut g) = ICD_ALLOWLIST.lock() {
                *g = parsed.filter(|v| !v.is_empty());
            }
        }
    });
}

#[cfg(target_os = "linux")]
static VULKAN_ICD_ENV_LOCK: Mutex<()> = Mutex::new(());

/// Process-environment scope for the Vulkan ICD filter. The loader consults
/// VK_DRIVER_FILES/VK_ICD_FILENAMES only while vkCreateInstance enumerates
/// drivers, but the variables are process-global: leaving them installed
/// leaks wgpu's hardware-specific narrowing into unrelated embedders in the
/// same process (notably CEF/Chromium, which must remain free to select its
/// bundled SwiftShader ICD). Serialize instance creation, snapshot the
/// caller's environment, and restore it as soon as the instance exists.
#[cfg(target_os = "linux")]
struct ScopedVulkanIcdEnv {
    _lock: std::sync::MutexGuard<'static, ()>,
    driver_files: Option<std::ffi::OsString>,
    icd_filenames: Option<std::ffi::OsString>,
}

#[cfg(target_os = "linux")]
impl ScopedVulkanIcdEnv {
    fn new(include_software: bool) -> Self {
        let lock = VULKAN_ICD_ENV_LOCK.lock().unwrap();
        let driver_files = std::env::var_os("VK_DRIVER_FILES");
        let icd_filenames = std::env::var_os("VK_ICD_FILENAMES");
        apply_vulkan_icd_filter(include_software);
        Self {
            _lock: lock,
            driver_files,
            icd_filenames,
        }
    }
}

#[cfg(target_os = "linux")]
impl Drop for ScopedVulkanIcdEnv {
    fn drop(&mut self) {
        match &self.driver_files {
            Some(v) => std::env::set_var("VK_DRIVER_FILES", v),
            None => std::env::remove_var("VK_DRIVER_FILES"),
        }
        match &self.icd_filenames {
            Some(v) => std::env::set_var("VK_ICD_FILENAMES", v),
            None => std::env::remove_var("VK_ICD_FILENAMES"),
        }
    }
}

/// Restrict the Vulkan loader's ICD set to drivers that can plausibly serve
/// this machine. The loader enumerates every /usr/share/vulkan/icd.d entry at
/// vkCreateInstance — on a typical distro that's 8-12 vendor drivers (radv,
/// anv, lvp, virtio, asahi, …), each dlopen'd, initialized, and queried only
/// to be discarded. That probing costs ~40-80MB of RSS (mesa ICDs pull in
/// libLLVM) plus startup latency. Filtering the ICD list to hardware that is
/// actually present avoids paying for drivers that can never serve a frame.
///
/// Detection: kernel DRM driver names under /sys/class/drm/card*/device/driver
/// plus /dev/nvidiactl for the proprietary NVIDIA driver (which may not own a
/// DRM node when nvidia-drm modeset is off). llvmpipe (lvp) is only kept when
/// `include_software` is set — the software-fallback tier creates its own
/// instance with that flag, so the ~40MB libLLVM lvp drags in isn't paid until
/// the fallback is actually needed. If nothing is detected, or a kernel driver
/// appears that isn't in the map, we leave the loader alone — full enumeration
/// is the safe default.
///
/// Overrides, in precedence order:
///   VK_DRIVER_FILES / VK_ICD_FILENAMES / VK_ADD_DRIVER_FILES set → no-op
///   DOWNDRAFT_VULKAN_ICD="all"   → disable the filter entirely
///   DOWNDRAFT_VULKAN_ICD="a:b"   → verbatim ICD json path list
///   DOWNDRAFT_VULKAN_ICD="nvidia,lvp" → filter to named ICDs (include lvp to
///     keep the software fallback working)
#[cfg(target_os = "linux")]
fn apply_vulkan_icd_filter(include_software: bool) {
    use std::collections::BTreeSet;

    // A pre-existing loader configuration always wins. Because the scoped
    // guard restores whatever this filter writes, any value visible here is
    // the embedder's own configuration rather than a leak from an earlier
    // downdraft instance.
    if std::env::var_os("VK_ADD_DRIVER_FILES").is_some()
        || std::env::var_os("VK_DRIVER_FILES").is_some()
        || std::env::var_os("VK_ICD_FILENAMES").is_some()
    {
        return;
    }
    if let Ok(v) = std::env::var("DOWNDRAFT_VULKAN_ICD") {
        if v == "all" || v.is_empty() {
            return;
        }
        let list = if v.contains(':') || v.ends_with(".json") {
            v.clone()
        } else {
            v.split(',')
                .map(|n| format!("/usr/share/vulkan/icd.d/{n}_icd.json"))
                .collect::<Vec<_>>()
                .join(":")
        };
        std::env::set_var("VK_DRIVER_FILES", &list);
        std::env::set_var("VK_ICD_FILENAMES", &list); // pre-1.3.234 loaders
        return;
    }

    let icd_for_driver = |name: &str| -> Option<&'static [&'static str]> {
        Some(match name {
            "nvidia" => &["nvidia_icd"],
            "amdgpu" => &["radeon_icd"],
            "i915" => &["intel_icd", "intel_hasvk_icd"],
            "xe" => &["intel_icd"],
            "virtio_gpu" => &["virtio_icd"],
            "msm" => &["freedreno_icd"],
            "panfrost" => &["panfrost_icd"],
            "v3d" | "vc4" | "vc6" => &["broadcom_icd"],
            "gfxstream" => &["gfxstream_vk_icd"],
            "apple" => &["asahi_icd"],
            "nouveau" => &["nouveau_icd"],
            _ => return None,
        })
    };

    let mut want: BTreeSet<&'static str> = BTreeSet::new();
    if std::path::Path::new("/dev/nvidiactl").exists() {
        want.insert("nvidia_icd");
    }
    if let Ok(entries) = std::fs::read_dir("/sys/class/drm") {
        for entry in entries.flatten() {
            let name = entry.file_name();
            let name = name.to_string_lossy();
            // cardN only — connectors (cardN-DP-1) and render nodes don't count.
            if !name.starts_with("card") || !name[4..].chars().all(|c| c.is_ascii_digit()) {
                continue;
            }
            let link = entry.path().join("device/driver");
            let Ok(target) = std::fs::read_link(&link) else {
                continue;
            };
            let Some(driver) = target.file_name().and_then(|n| n.to_str()) else {
                continue;
            };
            let Some(icds) = icd_for_driver(driver) else {
                // Unmapped kernel driver — don't risk excluding a working ICD.
                return;
            };
            want.extend(icds.iter().copied());
        }
    }
    if want.is_empty() {
        return;
    }
    // Host-pinned narrowing: keep only the allowlisted ICDs, but never let
    // the pin empty the set — the pinned hardware may be gone, and full
    // enumeration is the correct fallback, not "no adapters at all". On
    // Wayland the pin must also never hide the GPU driving the session's
    // outputs: gpu-state.json records whichever adapter last reached
    // requestDevice, and a pre-upgrade boot may have recorded the wrong
    // hybrid-GPU half. Trusting that pin again would deterministically wedge
    // every later boot behind the compositor's dmabuf import failure.
    let output_icds =
        wayland_output_gpu_model().and_then(|(vendor, _)| icds_for_pci_vendor(vendor));
    if let Ok(g) = ICD_ALLOWLIST.lock() {
        if let Some(allow) = g.as_ref() {
            let hides_output_gpu = output_icds
                .is_some_and(|icds| !icds.iter().any(|icd| allow.iter().any(|a| a == icd)));
            if hides_output_gpu {
                downdraft_native_log::dd_log!(
                    warn,
                    "gpu",
                    "ignoring sticky ICD allowlist {allow:?} — it hides the Wayland output GPU"
                );
            } else {
                let kept: BTreeSet<&'static str> = want
                    .iter()
                    .filter(|icd| allow.iter().any(|a| a == *icd))
                    .copied()
                    .collect();
                if !kept.is_empty() {
                    want = kept;
                }
            }
        }
    }
    if include_software {
        want.insert("lvp_icd");
    }
    let dirs = [
        "/usr/share/vulkan/icd.d",
        "/usr/local/share/vulkan/icd.d",
        "/etc/vulkan/icd.d",
    ];
    let mut files: Vec<String> = Vec::new();
    for icd in &want {
        for dir in dirs {
            let p = format!("{dir}/{icd}.json");
            if std::path::Path::new(&p).exists() {
                files.push(p);
                break;
            }
        }
    }
    if files.is_empty() {
        return;
    }
    let list = files.join(":");
    std::env::set_var("VK_DRIVER_FILES", &list);
    std::env::set_var("VK_ICD_FILENAMES", &list); // pre-1.3.234 loaders
}

/// backend_id flag bits for wgpu_shim_create_instance_ex (low byte is the
/// backend selector — see backend_selector):
///   0x100 — include software Vulkan ICDs (lvp/lavapipe) in the ICD filter.
///           The software-fallback tier creates a dedicated instance with
///           this flag so the primary instance can leave llvmpipe's ~40MB
///           libLLVM unloaded until the fallback is actually needed.
const ICD_INCLUDE_SOFTWARE: i32 = 0x100;

#[no_mangle]
pub extern "C" fn wgpu_shim_create_instance() -> Handle {
    wgpu_shim_create_instance_ex(0)
}

#[no_mangle]
pub extern "C" fn wgpu_shim_create_instance_ex(backend_id: i32) -> Handle {
    ffi!(ptr::null_mut(), {
        let _include_software = backend_id & ICD_INCLUDE_SOFTWARE != 0;
        let mut desc = InstanceDescriptor::new_without_display_handle_from_env();
        if let Some(backends) = backend_selector(backend_id & !ICD_INCLUDE_SOFTWARE) {
            desc.backends = backends;
        } else if std::env::var_os("WGPU_BACKEND").is_none() {
            // Default to primary backends only. Backends::all() on Linux pulls
            // in the GL backend, whose EGL init probes every installed mesa
            // driver + libLLVM (~60MB RSS) just to discard them — the
            // GL/virgl fallback already builds its second instance via an
            // explicit _ex selector, so nothing needs GL on the primary path.
            desc.backends = Backends::PRIMARY;
        }
        #[cfg(target_os = "linux")]
        let _vulkan_icd_env = desc
            .backends
            .contains(Backends::VULKAN)
            .then(|| ScopedVulkanIcdEnv::new(_include_software));
        // wgpu's GLES backend cannot present on Wayland without the
        // platform display handle (the EGL platform display comes from it).
        // GPU instances are created before the first window — the pump
        // thread's EventLoop may not exist yet — so bring it up when GL is
        // actually in play (it's second-tier, absent from the default
        // backend set, so primary-backend boots pay nothing). Unused by
        // Vulkan/Metal/Dx12.
        if desc.backends.contains(Backends::GL) {
            let display = crate::window::ensure_display();
            if let Some(d) = display {
                desc.display = Some(Box::new(d));
            }
        }
        let instance = Instance::new(desc);
        let handle = boxed(instance.clone());
        G_INSTANCES
            .lock()
            .unwrap()
            .push((handle as usize, instance));
        if G_INSTANCES.lock().unwrap().len() > 1 {
            downdraft_native_log::dd_log!(
                warn,
                "gpu",
                "second wgpu instance created — instances share the process-global pump; release the first before creating another"
            );
        }
        handle
    })
}

/// DOWNDRAFT_GPU adapter override — read at every adapter request so test
/// harnesses (cli `draft test`, MCP launch) can force it per process:
///   "swiftshader" → force_fallback_adapter (wgpu's software adapter, e.g.
///                   lavapipe/llvmpipe under Vulkan) regardless of the power
///                   preference the caller passed.
///   "hardware"    → real adapter path (the caller's power preference wins).
///   unset/other   → default behavior.
fn force_fallback_adapter() -> bool {
    matches!(std::env::var("DOWNDRAFT_GPU").as_deref(), Ok("swiftshader"))
}

/// Shared adapter request. `force_fallback` is the per-request flag the JS
/// side sets on retries (env can't be flipped mid-process — the runtime's
/// process.env mutation doesn't reach libc environ); the DOWNDRAFT_GPU env
/// still wins so harnesses that spawn with it keep working.
fn do_request_adapter(instance: &Instance, power_preference: i32, force_fallback: bool) -> Handle {
    let options = RequestAdapterOptions {
        power_preference: enums::power_preference(power_preference as u32),
        force_fallback_adapter: force_fallback || force_fallback_adapter(),
        compatible_surface: None,
        apply_limit_buckets: false,
    };
    match block_on_gpu(instance.request_adapter(&options)) {
        Some(Ok(adapter)) => boxed(adapter),
        Some(Err(e)) => {
            downdraft_native_log::dd_log!(error, "gpu", "adapter request failed: {e}");
            ptr::null_mut()
        }
        None => {
            downdraft_native_log::dd_log!(error, "gpu", "adapter request timed out");
            ptr::null_mut()
        }
    }
}

/// Surface-aware adapter request used by host boots. Besides passing the
/// surface into wgpu's compatibility filter (the raw request path cannot
/// prove presentability), Linux/Wayland hybrid graphics gets an exact
/// output-GPU override: when sysfs says one unambiguous PCI model drives
/// every connected output, pick that adapter out of the enumeration before
/// the power-preference sort can choose a GPU whose dmabufs the compositor
/// cannot import. High-performance requests follow the output adapter only
/// when it is itself discrete, so valid dGPU offload behind an iGPU-driven
/// panel is never downgraded. If the output adapter is absent (an explicit
/// ICD pin, driver loss, or incompatible surface) the normal wgpu request
/// ordering remains the fallback.
fn do_request_adapter_for_surface(
    instance: &Instance,
    surface_handle: Handle,
    power_preference: i32,
    force_fallback: bool,
) -> Handle {
    let force = force_fallback || force_fallback_adapter();
    let preference = enums::power_preference(power_preference as u32);
    if surface_handle.is_null() {
        return do_request_adapter(instance, power_preference, force);
    }

    // Hold the live-set lock across the request. wgpu::Surface is not Clone
    // (unlike most wgpu handles), while release_surface removes the handle
    // under this same lock before dropping its Box. That closes the
    // async-request/window-teardown race without changing the surface's
    // ownership model.
    let live = G_LIVE_SURFACES.lock().unwrap();
    if !live.contains(&(surface_handle as usize)) {
        drop(live);
        return do_request_adapter(instance, power_preference, force);
    }
    let surface = unsafe { obj::<Surface>(surface_handle) };

    // High-performance requests may follow the output only to another
    // discrete GPU. On a hybrid laptop whose panel/compositor is on the
    // iGPU, rendering on the dGPU is valid PRIME offload and must not be
    // overridden back onto the output GPU. Low-power/default ordering needs
    // no such device-class guard: wgpu actively prefers the iGPU even when
    // the desktop's outputs (and usually its compositor) belong to the dGPU
    // — the direction whose dmabufs NVIDIA-composited KWin sessions reject.
    #[cfg(target_os = "linux")]
    if !force {
        if let Some((vendor, device)) = wayland_output_gpu_model() {
            if let Some(adapters) = block_on_gpu(instance.enumerate_adapters(Backends::all())) {
                let chosen = adapters.into_iter().find(|adapter| {
                    let info = adapter.get_info();
                    info.vendor == vendor
                        && info.device == device
                        && !surface.get_capabilities(adapter).formats.is_empty()
                });
                if let Some(adapter) = chosen {
                    let info = adapter.get_info();
                    if follow_output_adapter(preference, info.device_type) {
                        downdraft_native_log::dd_log!(
                            debug,
                            "gpu",
                            "Wayland output adapter: {} ({vendor:#x}:{device:#x})",
                            info.name
                        );
                        return boxed(adapter);
                    }
                }
            }
        }
    }

    let options = RequestAdapterOptions {
        power_preference: preference,
        force_fallback_adapter: force,
        compatible_surface: Some(surface),
        apply_limit_buckets: false,
    };
    match block_on_gpu(instance.request_adapter(&options)) {
        Some(Ok(adapter)) => boxed(adapter),
        Some(Err(e)) => {
            downdraft_native_log::dd_log!(
                error,
                "gpu",
                "surface-compatible adapter request failed: {e}"
            );
            ptr::null_mut()
        }
        None => {
            downdraft_native_log::dd_log!(
                error,
                "gpu",
                "surface-compatible adapter request timed out"
            );
            ptr::null_mut()
        }
    }
}

#[no_mangle]
pub extern "C" fn wgpu_shim_request_adapter(instance: Handle, power_preference: i32) -> Handle {
    wgpu_shim_request_adapter_ex(instance, power_preference, 0)
}

#[no_mangle]
pub extern "C" fn wgpu_shim_request_adapter_ex(
    instance: Handle,
    power_preference: i32,
    force_fallback: i32,
) -> Handle {
    ffi!(ptr::null_mut(), unsafe {
        do_request_adapter(
            obj::<Instance>(instance),
            power_preference,
            force_fallback != 0,
        )
    })
}

/// Surface-compatible variant of wgpu_shim_request_adapter_ex. Optional FFI
/// addition — older JS runtimes simply keep using the surface-less export.
#[no_mangle]
pub extern "C" fn wgpu_shim_request_adapter_for_surface(
    instance: Handle,
    surface: Handle,
    power_preference: i32,
    force_fallback: i32,
) -> Handle {
    ffi!(ptr::null_mut(), unsafe {
        do_request_adapter_for_surface(
            obj::<Instance>(instance),
            surface,
            power_preference,
            force_fallback != 0,
        )
    })
}

/// wgpu's Performance allocator reserves large memory blocks up front
/// (hundreds of MB as devices grow). Most DownDraft apps don't allocate GPU
/// resources aggressively enough to benefit, so MemoryUsage is the default;
/// DOWNDRAFT_GPU_MEMORY_HINTS=performance|perf opts back into the old mode.
/// The memory aliases remain accepted for compatibility with the original
/// opt-in knob.
fn parse_memory_hints(value: Option<&str>) -> MemoryHints {
    let normalized = value
        .unwrap_or("")
        .trim()
        .chars()
        .filter(|c| *c != '-' && *c != '_')
        .flat_map(char::to_lowercase)
        .collect::<String>();
    match normalized.as_str() {
        "performance" | "perf" => MemoryHints::Performance,
        _ => MemoryHints::MemoryUsage,
    }
}

fn memory_hints_with_override(value: Option<&str>, override_mode: i32) -> MemoryHints {
    match override_mode {
        0 => MemoryHints::MemoryUsage,
        1 => MemoryHints::Performance,
        _ => parse_memory_hints(value),
    }
}

/// Optional FFI extension: override the allocator mode for subsequently
/// created devices. -1 clears the override (env/default), 0 selects
/// MemoryUsage, 1 selects Performance; other values are ignored.
#[no_mangle]
pub extern "C" fn wgpu_shim_set_memory_hints(mode: i32) {
    if (-1..=1).contains(&mode) {
        G_MEMORY_HINTS_OVERRIDE.store(mode, Ordering::Relaxed);
    }
}

#[cfg(test)]
mod memory_hint_tests {
    use super::{memory_hints_with_override, parse_memory_hints};
    use wgpu::MemoryHints;

    #[test]
    fn memory_usage_is_the_default() {
        assert!(matches!(parse_memory_hints(None), MemoryHints::MemoryUsage));
        assert!(matches!(
            parse_memory_hints(Some("")),
            MemoryHints::MemoryUsage
        ));
    }

    #[test]
    fn memory_aliases_remain_accepted() {
        assert!(matches!(
            parse_memory_hints(Some("memory")),
            MemoryHints::MemoryUsage
        ));
        assert!(matches!(
            parse_memory_hints(Some("memory-usage")),
            MemoryHints::MemoryUsage
        ));
        assert!(matches!(
            parse_memory_hints(Some("MemoryUsage")),
            MemoryHints::MemoryUsage
        ));
        assert!(matches!(
            parse_memory_hints(Some("memoryusage")),
            MemoryHints::MemoryUsage
        ));
    }

    #[test]
    fn performance_is_an_explicit_opt_in() {
        assert!(matches!(
            parse_memory_hints(Some("performance")),
            MemoryHints::Performance
        ));
        assert!(matches!(
            parse_memory_hints(Some("Performance")),
            MemoryHints::Performance
        ));
        assert!(matches!(
            parse_memory_hints(Some("perf")),
            MemoryHints::Performance
        ));
    }

    #[test]
    fn ffi_override_wins_over_the_env_default() {
        assert!(matches!(
            memory_hints_with_override(Some("performance"), 0),
            MemoryHints::MemoryUsage
        ));
        assert!(matches!(
            memory_hints_with_override(None, 1),
            MemoryHints::Performance
        ));
        assert!(matches!(
            memory_hints_with_override(Some("performance"), -1),
            MemoryHints::Performance
        ));
    }
}

/// limits: flat (fieldIndex, lo32, hi32) triples using the wgpu-wrapper.ts
/// LIMIT_FIELD_INDEX numbering (0..30; the two u64 fields are single indices
/// 13/14 and 18). features: u32 WGPUFeatureName values. Shared by the sync
/// and async request_device entry points.
unsafe fn parse_device_desc(
    adapter: &Adapter,
    limits_ptr: *const u32,
    limit_count: u32,
    features_ptr: *const u32,
    feature_count: u32,
) -> DeviceDescriptor<'static> {
    let mut limits = adapter.limits();
    if !limits_ptr.is_null() {
        let flat = std::slice::from_raw_parts(limits_ptr, limit_count as usize * 3);
        for i in 0..limit_count as usize {
            let field = flat[i * 3];
            let value = flat[i * 3 + 1] as u64 | (flat[i * 3 + 2] as u64) << 32;
            let v32 = value as u32;
            match field {
                0 => limits.max_texture_dimension_1d = v32,
                1 => limits.max_texture_dimension_2d = v32,
                2 => limits.max_texture_dimension_3d = v32,
                3 => limits.max_texture_array_layers = v32,
                4 => limits.max_bind_groups = v32,
                // 5 = maxBindGroupsPlusVertexBuffers — removed from wgpu
                // Limits in v25; the field is accepted on the wire but has
                // no wgpu counterpart to set.
                6 => limits.max_bindings_per_bind_group = v32,
                7 => limits.max_dynamic_uniform_buffers_per_pipeline_layout = v32,
                8 => limits.max_dynamic_storage_buffers_per_pipeline_layout = v32,
                9 => limits.max_sampled_textures_per_shader_stage = v32,
                10 => limits.max_samplers_per_shader_stage = v32,
                11 => limits.max_storage_buffers_per_shader_stage = v32,
                12 => limits.max_storage_textures_per_shader_stage = v32,
                13 => limits.max_uniform_buffers_per_shader_stage = v32,
                14 => limits.max_uniform_buffer_binding_size = value,
                15 => limits.max_storage_buffer_binding_size = value,
                16 => limits.min_uniform_buffer_offset_alignment = v32,
                17 => limits.min_storage_buffer_offset_alignment = v32,
                18 => limits.max_vertex_buffers = v32,
                19 => limits.max_buffer_size = value,
                20 => limits.max_vertex_attributes = v32,
                21 => limits.max_vertex_buffer_array_stride = v32,
                22 => limits.max_inter_stage_shader_variables = v32,
                23 => limits.max_color_attachments = v32,
                24 => limits.max_color_attachment_bytes_per_sample = v32,
                25 => limits.max_compute_workgroup_storage_size = v32,
                26 => limits.max_compute_invocations_per_workgroup = v32,
                27 => limits.max_compute_workgroup_size_x = v32,
                28 => limits.max_compute_workgroup_size_y = v32,
                29 => limits.max_compute_workgroup_size_z = v32,
                30 => limits.max_compute_workgroups_per_dimension = v32,
                31 => limits.max_immediate_size = v32,
                _ => {}
            }
        }
    }

    let mut features = Features::empty();
    if !features_ptr.is_null() {
        let flat = std::slice::from_raw_parts(features_ptr, feature_count as usize);
        for i in 0..feature_count as usize {
            features |= enums::feature(flat[i]);
        }
    }

    let memory_hints = memory_hints_with_override(
        std::env::var("DOWNDRAFT_GPU_MEMORY_HINTS").ok().as_deref(),
        G_MEMORY_HINTS_OVERRIDE.load(Ordering::Relaxed),
    );

    DeviceDescriptor {
        label: None,
        required_features: features,
        required_limits: limits,
        experimental_features: ExperimentalFeatures::disabled(),
        memory_hints,
        trace: Trace::Off,
    }
}

/// Wrap a completed request_device result into the ShimDevice box (lost
/// callback, uncaptured-error hook, G_DEVICE registration). Shared by the
/// sync and async request paths — runs on whichever thread completed the
/// request; all touched state is Mutex-guarded.
fn finish_device_request(
    adapter: &Adapter,
    res: Option<Result<(Device, Queue), RequestDeviceError>>,
) -> Handle {
    match res {
        Some(Ok((device, queue))) => {
            let lost = std::sync::Arc::new(Mutex::new(None));
            let lost_cb = lost.clone();
            device.set_device_lost_callback(move |reason, msg| {
                downdraft_native_log::dd_log!(
                    error,
                    "gpu",
                    "device lost (reason={reason:?}): {msg}"
                );
                *lost_cb.lock().unwrap() = Some((enums::device_lost_reason(reason), msg));
            });
            device.on_uncaptured_error(std::sync::Arc::new(log_uncaptured));
            *G_DEVICE.lock().unwrap() = Some(device.clone());
            let h = boxed(ShimDevice {
                device,
                queue,
                adapter: adapter.clone(),
                lost,
                pipeline_cache: Mutex::new(None),
            });
            G_LIVE_DEVICES.lock().unwrap().insert(h as usize);
            h
        }
        Some(Err(e)) => {
            downdraft_native_log::dd_log!(error, "gpu", "device request failed: {e}");
            ptr::null_mut()
        }
        None => {
            downdraft_native_log::dd_log!(error, "gpu", "device request timed out");
            ptr::null_mut()
        }
    }
}

#[no_mangle]
pub extern "C" fn wgpu_shim_request_device(
    adapter: Handle,
    limits_ptr: *const u32,
    limit_count: u32,
    features_ptr: *const u32,
    feature_count: u32,
) -> Handle {
    ffi!(ptr::null_mut(), unsafe {
        let adapter = obj::<Adapter>(adapter);
        let desc = parse_device_desc(
            adapter,
            limits_ptr,
            limit_count,
            features_ptr,
            feature_count,
        );
        finish_device_request(adapter, block_on_gpu(adapter.request_device(&desc)))
    })
}

// ── Async request ops (JS-visible polling) ──
// request_adapter/request_device spend up to hundreds of ms inside
// block_on_gpu's spin — the synchronous exports above pin the calling JS
// thread for that entire stretch, which stalls module load, the event pump,
// and the boot splash. The _async variants run the same bounded wait on a
// detached thread and hand back a token; the JS side polls
// wgpu_shim_async_poll between event-loop yields and collects the result
// with wgpu_shim_async_take. Failed/cancelled ops complete with a null
// handle (poll=1, take=null) — identical outcome to the sync path.

static NEXT_OP_TOKEN: AtomicU64 = AtomicU64::new(1);
/// In-flight async requests: token → receiver the worker thread sends its
/// boxed handle result (usize-cast; 0 on failure) through. Raw pointers are
/// !Send — the channel carries the address, not the pointer.
static PENDING_OPS: LazyLock<Mutex<HashMap<u64, mpsc::Receiver<usize>>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));
/// Completed results awaiting wgpu_shim_async_take (usize-cast handles).
static COMPLETED_OPS: LazyLock<Mutex<HashMap<u64, usize>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

fn spawn_op<F>(work: F) -> u64
where
    F: FnOnce() -> Handle + Send + 'static,
{
    let (tx, rx) = mpsc::channel::<usize>();
    std::thread::spawn(move || {
        let _ = tx.send(work() as usize);
    });
    let token = NEXT_OP_TOKEN.fetch_add(1, Ordering::Relaxed);
    PENDING_OPS.lock().unwrap().insert(token, rx);
    token
}

#[no_mangle]
pub extern "C" fn wgpu_shim_request_adapter_async(instance: Handle, power_preference: i32) -> u64 {
    wgpu_shim_request_adapter_async_ex(instance, power_preference, 0)
}

#[no_mangle]
pub extern "C" fn wgpu_shim_request_adapter_async_ex(
    instance: Handle,
    power_preference: i32,
    force_fallback: i32,
) -> u64 {
    ffi!(0, unsafe {
        // Clone the Arc-backed instance — the JS side may release its box
        // while the request is still in flight.
        let instance = obj::<Instance>(instance).clone();
        let force_fallback = force_fallback != 0;
        spawn_op(move || do_request_adapter(&instance, power_preference, force_fallback))
    })
}

/// Async surface-compatible adapter request. The surface handle travels as
/// usize because raw pointers are !Send; do_request_adapter_for_surface
/// revalidates it under G_LIVE_SURFACES before dereferencing and holds that
/// lock for the request so release_surface cannot free it mid-use.
#[no_mangle]
pub extern "C" fn wgpu_shim_request_adapter_for_surface_async(
    instance: Handle,
    surface: Handle,
    power_preference: i32,
    force_fallback: i32,
) -> u64 {
    ffi!(0, unsafe {
        let instance = obj::<Instance>(instance).clone();
        let surface = surface as usize;
        let force_fallback = force_fallback != 0;
        spawn_op(move || {
            do_request_adapter_for_surface(
                &instance,
                surface as Handle,
                power_preference,
                force_fallback,
            )
        })
    })
}

#[no_mangle]
pub extern "C" fn wgpu_shim_request_device_async(
    adapter: Handle,
    limits_ptr: *const u32,
    limit_count: u32,
    features_ptr: *const u32,
    feature_count: u32,
) -> u64 {
    ffi!(0, unsafe {
        let adapter = obj::<Adapter>(adapter);
        // Parse on the calling thread — the flat arrays point into JS memory
        // that is only valid for the duration of this FFI call.
        let desc = parse_device_desc(
            adapter,
            limits_ptr,
            limit_count,
            features_ptr,
            feature_count,
        );
        let adapter = adapter.clone();
        spawn_op(move || {
            finish_device_request(&adapter, block_on_gpu(adapter.request_device(&desc)))
        })
    })
}

/// 0 = still pending, 1 = complete (collect via wgpu_shim_async_take),
/// -1 = unknown token (already taken / never existed).
#[no_mangle]
pub extern "C" fn wgpu_shim_async_poll(token: u64) -> i32 {
    ffi!(-1, {
        let mut pending = PENDING_OPS.lock().unwrap();
        match pending.get(&token) {
            None => {
                if COMPLETED_OPS.lock().unwrap().contains_key(&token) {
                    1
                } else {
                    -1
                }
            }
            Some(rx) => match rx.try_recv() {
                Ok(handle) => {
                    pending.remove(&token);
                    COMPLETED_OPS.lock().unwrap().insert(token, handle);
                    1
                }
                Err(mpsc::TryRecvError::Empty) => 0,
                Err(mpsc::TryRecvError::Disconnected) => {
                    pending.remove(&token);
                    COMPLETED_OPS.lock().unwrap().insert(token, 0);
                    1
                }
            },
        }
    })
}

/// Collect a completed op's handle (null on failure). Consumes the token.
#[no_mangle]
pub extern "C" fn wgpu_shim_async_take(token: u64) -> Handle {
    ffi!(ptr::null_mut(), {
        PENDING_OPS.lock().unwrap().remove(&token);
        COMPLETED_OPS
            .lock()
            .unwrap()
            .remove(&token)
            .map(|h| h as Handle)
            .unwrap_or(ptr::null_mut())
    })
}

#[no_mangle]
pub extern "C" fn wgpu_shim_device_get_queue(device: Handle) -> Handle {
    ffi!(ptr::null_mut(), unsafe {
        boxed(obj::<ShimDevice>(device).queue.clone())
    })
}

#[no_mangle]
pub extern "C" fn wgpu_shim_process_events(instance: Handle) {
    ffi!((), unsafe {
        if instance.is_null() {
            pump(false);
        } else {
            obj::<Instance>(instance).poll_all(false);
            report_tick(&[(instance as usize, obj::<Instance>(instance).clone())]);
        }
    });
}

/// 0 = alive, else WGPUDeviceLostReason. Message copied into out_msg.
#[no_mangle]
pub extern "C" fn wgpu_shim_device_poll_lost(
    device: Handle,
    out_msg: *mut c_char,
    out_msg_size: i32,
) -> u32 {
    ffi!(0, unsafe {
        let lost = obj::<ShimDevice>(device).lost.lock().unwrap();
        match lost.as_ref() {
            None => 0,
            Some((reason, msg)) => {
                if !out_msg.is_null() && out_msg_size > 0 {
                    let bytes = msg.as_bytes();
                    let n = bytes.len().min(out_msg_size as usize - 1);
                    ptr::copy_nonoverlapping(bytes.as_ptr(), out_msg as *mut u8, n);
                    *out_msg.add(n) = 0;
                }
                *reason
            }
        }
    })
}

// ── Buffers ──

#[no_mangle]
pub extern "C" fn wgpu_shim_create_buffer(
    device: Handle,
    size: u64,
    usage: u32,
    mapped_at_creation: i32,
) -> Handle {
    ffi!(ptr::null_mut(), unsafe {
        boxed(
            obj::<ShimDevice>(device)
                .device
                .create_buffer(&BufferDescriptor {
                    label: None,
                    size,
                    usage: BufferUsages::from_bits_retain(usage),
                    mapped_at_creation: mapped_at_creation != 0,
                }),
        )
    })
}

#[no_mangle]
pub extern "C" fn wgpu_shim_queue_write_buffer(
    queue: Handle,
    buffer: Handle,
    offset: u64,
    data: *const u8,
    size: usize,
) {
    ffi!((), unsafe {
        let bytes = flat(data, size);
        obj::<Queue>(queue).write_buffer(obj::<Buffer>(buffer), offset, bytes);
    });
}

#[no_mangle]
pub extern "C" fn wgpu_shim_buffer_map_async(
    buffer: Handle,
    mode: u32,
    offset: u64,
    size: u64,
) -> u32 {
    ffi!(1, unsafe {
        let buffer = obj::<Buffer>(buffer);
        let (tx, rx) = std::sync::mpsc::channel();
        let mode = enums::map_mode(mode);
        let cb = move |res: Result<(), BufferAsyncError>| {
            let _ = tx.send(res.is_ok());
        };
        if size == WHOLE_SIZE {
            buffer.map_async(mode, offset.., cb);
        } else {
            buffer.map_async(mode, offset..offset + size, cb);
        }
        match pump_until(&rx) {
            Some(true) => 3, // WGPUBufferMapState_Mapped
            _ => 1,          // Unmapped
        }
    })
}

#[no_mangle]
pub extern "C" fn wgpu_shim_buffer_write_mapped(
    buffer: Handle,
    offset: u64,
    data: *const u8,
    size: u64,
) -> i32 {
    ffi!(1, unsafe {
        let src = flat(data, size as usize);
        let Ok(mut view) = obj::<Buffer>(buffer).get_mapped_range_mut(offset..offset + size) else {
            return 1;
        };
        view.copy_from_slice(src);
        0
    })
}

#[no_mangle]
pub extern "C" fn wgpu_shim_buffer_read_mapped(
    buffer: Handle,
    offset: u64,
    size: u64,
    out_data: *mut u8,
    out_size: i32,
) -> i32 {
    ffi!(1, unsafe {
        if out_size < size as i32 {
            return 2;
        }
        let Ok(view) = obj::<Buffer>(buffer).get_mapped_range(offset..offset + size) else {
            return 1;
        };
        ptr::copy_nonoverlapping(view.as_ptr(), out_data, size as usize);
        0
    })
}

#[no_mangle]
pub extern "C" fn wgpu_shim_buffer_unmap(buffer: Handle) {
    ffi!((), unsafe { obj::<Buffer>(buffer).unmap() });
}

// ── Shader ──

#[no_mangle]
pub extern "C" fn wgpu_shim_create_shader_module(device: Handle, wgsl: *const c_char) -> Handle {
    ffi!(ptr::null_mut(), unsafe {
        let code = cstr(wgsl);
        // Eager naga check: shader compile errors otherwise surface lazily
        // (and cryptically) at first pipeline use — report them here where
        // the failing source is still in hand.
        match wgpu::naga::front::wgsl::parse_str(&code) {
            Err(e) => downdraft_native_log::dd_log!(
                error,
                "gpu",
                "shader parse error: {}\n--- source head ---\n{}\n---",
                e.emit_to_string_with_path(&code, "shader.wgsl"),
                &code[..code.len().min(300)]
            ),
            Ok(m) => {
                let mut v = wgpu::naga::valid::Validator::new(
                    wgpu::naga::valid::ValidationFlags::all(),
                    wgpu::naga::valid::Capabilities::all(),
                );
                if let Err(e) = v.validate(&m) {
                    downdraft_native_log::dd_log!(
                        error,
                        "gpu",
                        "shader validation error: {}\n--- source head ---\n{}\n---",
                        e.emit_to_string_with_path(&code, "shader.wgsl"),
                        &code[..code.len().min(300)]
                    );
                }
            }
        }
        boxed(
            obj::<ShimDevice>(device)
                .device
                .create_shader_module(ShaderModuleDescriptor {
                    label: None,
                    source: ShaderSource::Wgsl(code.into()),
                }),
        )
    })
}

/// Static "[]" — matches the C shim (wgpu-native's getCompilationInfo panicked;
/// real validation moves to naga in Phase 6). Do NOT free.
#[no_mangle]
pub extern "C" fn wgpu_shim_shader_get_compilation_info(_shader: Handle) -> *mut c_char {
    ffi!(ptr::null_mut(), { c"[]".as_ptr() as *mut c_char })
}

// ── Textures ──

/// Clone a texture handle into a new, independently owned box. wgpu textures
/// are Arc-backed aliases, so this shares the same underlying texture — it
/// does not allocate or copy GPU storage. Cross-thread consumers must receive
/// this owning alias rather than borrowing the creator's raw box: the creator
/// may then release its handle at any time without invalidating the consumer.
#[no_mangle]
pub extern "C" fn wgpu_shim_clone_texture(texture: Handle) -> Handle {
    ffi!(ptr::null_mut(), unsafe {
        if texture.is_null() {
            return ptr::null_mut();
        }
        boxed(obj::<Texture>(texture).clone())
    })
}

#[allow(clippy::too_many_arguments)]
#[no_mangle]
pub extern "C" fn wgpu_shim_create_texture(
    device: Handle,
    width: u32,
    height: u32,
    depth_or_array_layers: u32,
    mip_level_count: u32,
    sample_count: u32,
    dimension: u32,
    format: u32,
    usage: u32,
    view_format_count: u32,
    view_formats: *const u32,
) -> Handle {
    ffi!(ptr::null_mut(), unsafe {
        let Some(format) = enums::texture_format(format) else {
            downdraft_native_log::dd_log!(
                error,
                "gpu",
                "create_texture: invalid texture format 0x{format:x}"
            );
            return ptr::null_mut();
        };
        let mut vf = Vec::new();
        if !view_formats.is_null() && view_format_count > 0 {
            let raw = std::slice::from_raw_parts(view_formats, view_format_count as usize);
            for (i, &f) in raw.iter().enumerate() {
                match enums::texture_format(f) {
                    Some(f) => vf.push(f),
                    None => {
                        downdraft_native_log::dd_log!(
                            error,
                            "gpu",
                            "create_texture: invalid view format 0x{f:x} at index {i}"
                        );
                        return ptr::null_mut();
                    }
                }
            }
        }
        boxed(
            obj::<ShimDevice>(device)
                .device
                .create_texture(&TextureDescriptor {
                    label: None,
                    size: Extent3d {
                        width,
                        height,
                        depth_or_array_layers,
                    },
                    mip_level_count,
                    sample_count,
                    dimension: enums::texture_dimension(dimension),
                    format,
                    usage: TextureUsages::from_bits_retain(usage),
                    view_formats: &vf,
                }),
        )
    })
}

#[allow(clippy::too_many_arguments)]
#[no_mangle]
pub extern "C" fn wgpu_shim_texture_create_view(
    texture: Handle,
    format: u32,
    dimension: u32,
    aspect: u32,
    base_mip_level: u32,
    mip_level_count: u32,
    base_array_layer: u32,
    array_layer_count: u32,
) -> Handle {
    ffi!(ptr::null_mut(), unsafe {
        let fmt = if format == 0 {
            None
        } else {
            match enums::texture_format(format) {
                Some(f) => Some(f),
                None => {
                    downdraft_native_log::dd_log!(
                        error,
                        "gpu",
                        "texture_create_view: invalid format 0x{format:x}"
                    );
                    return ptr::null_mut();
                }
            }
        };
        boxed(obj::<Texture>(texture).create_view(&TextureViewDescriptor {
            label: None,
            format: fmt,
            dimension: if dimension == 0 {
                None
            } else {
                Some(enums::texture_view_dimension(dimension))
            },
            usage: None,
            aspect: enums::texture_aspect(aspect),
            base_mip_level,
            mip_level_count: if mip_level_count == u32::MAX {
                None
            } else {
                Some(mip_level_count)
            },
            base_array_layer,
            array_layer_count: if array_layer_count == u32::MAX {
                None
            } else {
                Some(array_layer_count)
            },
        }))
    })
}

#[allow(clippy::too_many_arguments)]
#[no_mangle]
pub extern "C" fn wgpu_shim_queue_write_texture(
    queue: Handle,
    texture: Handle,
    data: *const u8,
    data_size: usize,
    mip_level: u32,
    origin_x: u32,
    origin_y: u32,
    origin_z: u32,
    aspect: u32,
    layout_offset: u64,
    bytes_per_row: u32,
    rows_per_image: u32,
    width: u32,
    height: u32,
    depth: u32,
) {
    ffi!((), unsafe {
        let bytes = flat(data, data_size);
        let dest = TexelCopyTextureInfo {
            texture: obj::<Texture>(texture),
            mip_level,
            origin: Origin3d {
                x: origin_x,
                y: origin_y,
                z: origin_z,
            },
            aspect: if aspect == 0 {
                TextureAspect::All
            } else {
                enums::texture_aspect(aspect)
            },
        };
        let layout = TexelCopyBufferLayout {
            offset: layout_offset,
            bytes_per_row: if bytes_per_row == 0 {
                None
            } else {
                Some(bytes_per_row)
            },
            rows_per_image: Some(if rows_per_image == 0 {
                height
            } else {
                rows_per_image
            }),
        };
        obj::<Queue>(queue).write_texture(
            dest,
            bytes,
            layout,
            Extent3d {
                width,
                height,
                depth_or_array_layers: depth,
            },
        );
    });
}

/// RGBA8 source → upload-layout conversion for copyExternalImageToTexture:
/// copies `copy_row_bytes` per row into the 256-aligned `dst_row_bytes`
/// stride, optionally swapping R<->B (BGRA destinations) and/or
/// premultiplying RGB by alpha. Doing this in JS was an O(w*h) scalar loop
/// on the render thread; here the swizzle compiles to word-level ops.
///
/// `flags`: bit0 = BGRA swap, bit1 = premultiply alpha. Bytes of each
/// destination row past `copy_row_bytes` are left untouched (the JS side
/// allocates the buffer zeroed).
///
/// Returns 0 on success, -1 on a layout/size mismatch (JS falls back).
#[allow(clippy::too_many_arguments)]
#[no_mangle]
pub extern "C" fn wgpu_shim_swizzle_image(
    src: *const u8,
    src_len: usize,
    src_row_bytes: u32,
    dst: *mut u8,
    dst_len: usize,
    dst_row_bytes: u32,
    copy_row_bytes: u32,
    height: u32,
    flags: u32,
) -> i32 {
    ffi!(-1, unsafe {
        if src.is_null() || dst.is_null() {
            return -1;
        }
        let src_row = src_row_bytes as usize;
        let dst_row = dst_row_bytes as usize;
        let copy_row = copy_row_bytes as usize;
        let h = height as usize;
        if copy_row % 4 != 0 || copy_row > src_row || copy_row > dst_row {
            return -1;
        }
        if (src_len as usize) < src_row * h || dst_len < dst_row * h {
            return -1;
        }
        let src = std::slice::from_raw_parts(src, src_row * h);
        let dst = std::slice::from_raw_parts_mut(dst, dst_row * h);
        let swap_rb = flags & 1 != 0;
        let premultiply = flags & 2 != 0;
        for y in 0..h {
            let s = &src[y * src_row..y * src_row + copy_row];
            let d = &mut dst[y * dst_row..y * dst_row + copy_row];
            if !swap_rb && !premultiply {
                d.copy_from_slice(s);
            } else if swap_rb && !premultiply {
                // Word-level R<->B swap: for LE u32 R|G<<8|B<<16|A<<24 the
                // BGRA pixel is (v & 0xFF00FF00) | (v << 16 & 0xFF0000) | (v >> 16 & 0xFF).
                for (sp, dp) in s.chunks_exact(4).zip(d.chunks_exact_mut(4)) {
                    let v = u32::from_ne_bytes([sp[0], sp[1], sp[2], sp[3]]);
                    let w = (v & 0xFF00FF00) | ((v & 0xFF) << 16) | ((v >> 16) & 0xFF);
                    dp.copy_from_slice(&w.to_ne_bytes());
                }
            } else {
                for (sp, dp) in s.chunks_exact(4).zip(d.chunks_exact_mut(4)) {
                    let a = sp[3] as u32;
                    // (c*a + 127)/255 == round(c*a/255) for all c,a in 0..=255.
                    let (r, g, b) = if premultiply && a != 255 {
                        (
                            ((sp[0] as u32 * a + 127) / 255) as u8,
                            ((sp[1] as u32 * a + 127) / 255) as u8,
                            ((sp[2] as u32 * a + 127) / 255) as u8,
                        )
                    } else {
                        (sp[0], sp[1], sp[2])
                    };
                    if swap_rb {
                        dp.copy_from_slice(&[b, g, r, sp[3]]);
                    } else {
                        dp.copy_from_slice(&[r, g, b, sp[3]]);
                    }
                }
            }
        }
        0
    })
}

// ── Sampler ──

#[allow(clippy::too_many_arguments)]
#[no_mangle]
pub extern "C" fn wgpu_shim_create_sampler(
    device: Handle,
    mag_filter: u32,
    min_filter: u32,
    mipmap_filter: u32,
    address_mode_u: u32,
    address_mode_v: u32,
    address_mode_w: u32,
    lod_min_clamp: f32,
    lod_max_clamp: f32,
    compare: u32,
    max_anisotropy: u32,
) -> Handle {
    ffi!(ptr::null_mut(), unsafe {
        boxed(
            obj::<ShimDevice>(device)
                .device
                .create_sampler(&SamplerDescriptor {
                    label: None,
                    address_mode_u: enums::address_mode(address_mode_u),
                    address_mode_v: enums::address_mode(address_mode_v),
                    address_mode_w: enums::address_mode(address_mode_w),
                    mag_filter: enums::filter_mode(mag_filter),
                    min_filter: enums::filter_mode(min_filter),
                    mipmap_filter: enums::mipmap_filter_mode(mipmap_filter),
                    lod_min_clamp,
                    lod_max_clamp,
                    compare: enums::sampler_compare(compare),
                    anisotropy_clamp: (if max_anisotropy == 0 {
                        1
                    } else {
                        max_anisotropy
                    }) as u16,
                    border_color: None,
                }),
        )
    })
}

// ── Bind groups ──
// Layout entries: 11 u32 each [binding, visibility, bufferType, samplerType,
// textureSampleType, textureViewDim, storageAccess, storageFormat,
// hasDynamicOffset, minBindingSizeLo, minBindingSizeHi].
// Exactly one of the type fields is non-zero per entry (0 = BindingNotUsed in
// webgpu.h); a fully-zero entry degrades to an unused uniform-buffer slot,
// mirroring the C zeroed-struct behavior.

#[no_mangle]
pub extern "C" fn wgpu_shim_create_bind_group_layout(
    device: Handle,
    entry_count: u32,
    entries_flat: *const u32,
) -> Handle {
    ffi!(ptr::null_mut(), unsafe {
        let flat = flat(entries_flat, entry_count as usize * 11);
        let mut entries = Vec::with_capacity(entry_count as usize);
        for i in 0..entry_count as usize {
            let e = &flat[i * 11..];
            let ty = if e[6] != 0 {
                let Some(format) = enums::texture_format(e[7]) else {
                    downdraft_native_log::dd_log!(error, "gpu",
                        "create_bind_group_layout: invalid storage texture format 0x{:x} (binding {})",
                        e[7], e[0]
                    );
                    return ptr::null_mut();
                };
                BindingType::StorageTexture {
                    access: enums::storage_texture_access(e[6]),
                    format,
                    view_dimension: enums::texture_view_dimension(e[5]),
                }
            } else if e[4] != 0 {
                BindingType::Texture {
                    sample_type: enums::texture_sample_type(e[4]),
                    view_dimension: enums::texture_view_dimension(e[5]),
                    multisampled: false,
                }
            } else if e[3] != 0 {
                BindingType::Sampler(enums::sampler_binding_type(e[3]))
            } else {
                let size = e[9] as u64 | (e[10] as u64) << 32;
                BindingType::Buffer {
                    ty: enums::buffer_binding_type(e[2]),
                    has_dynamic_offset: e[8] != 0,
                    min_binding_size: BufferSize::new(size),
                }
            };
            entries.push(BindGroupLayoutEntry {
                binding: e[0],
                visibility: ShaderStages::from_bits_retain(e[1]),
                ty,
                count: None,
            });
        }
        boxed(obj::<ShimDevice>(device).device.create_bind_group_layout(
            &BindGroupLayoutDescriptor {
                label: None,
                entries: &entries,
            },
        ))
    })
}

#[no_mangle]
pub extern "C" fn wgpu_shim_create_pipeline_layout(
    device: Handle,
    layout_count: u32,
    layouts: *const Handle,
) -> Handle {
    ffi!(ptr::null_mut(), unsafe {
        let ptrs = flat(layouts, layout_count as usize);
        let bgls: Vec<Option<&BindGroupLayout>> = ptrs
            .iter()
            .map(|&p| {
                if p.is_null() {
                    None
                } else {
                    Some(obj::<BindGroupLayout>(p))
                }
            })
            .collect();
        boxed(
            obj::<ShimDevice>(device)
                .device
                .create_pipeline_layout(&PipelineLayoutDescriptor {
                    label: None,
                    bind_group_layouts: &bgls,
                    immediate_size: 0,
                }),
        )
    })
}

// Bind group entries: 8 u32 each [binding, resourceType, ptrLo, ptrHi,
// offsetLo, offsetHi, sizeLo, sizeHi]. resourceType: 0=buffer, 1=sampler,
// 2=texture view. size 0 or WHOLE_SIZE → whole buffer (None).
#[no_mangle]
pub extern "C" fn wgpu_shim_create_bind_group(
    device: Handle,
    layout: Handle,
    entry_count: u32,
    entries_flat: *const u32,
) -> Handle {
    ffi!(ptr::null_mut(), unsafe {
        let flat = flat(entries_flat, entry_count as usize * 8);
        let mut entries = Vec::with_capacity(entry_count as usize);
        for i in 0..entry_count as usize {
            let e = &flat[i * 8..];
            let resource = read_ptr(&e[2..4]);
            let offset = e[4] as u64 | (e[5] as u64) << 32;
            let size = e[6] as u64 | (e[7] as u64) << 32;
            let res = match e[1] {
                1 => BindingResource::Sampler(obj::<Sampler>(resource)),
                2 => BindingResource::TextureView(obj::<TextureView>(resource)),
                _ => BindingResource::Buffer(BufferBinding {
                    buffer: obj::<Buffer>(resource),
                    offset,
                    size: if size == 0 || size == WHOLE_SIZE {
                        None
                    } else {
                        std::num::NonZeroU64::new(size)
                    },
                }),
            };
            entries.push(BindGroupEntry {
                binding: e[0],
                resource: res,
            });
        }
        boxed(
            obj::<ShimDevice>(device)
                .device
                .create_bind_group(&BindGroupDescriptor {
                    label: None,
                    layout: obj::<BindGroupLayout>(layout),
                    entries: &entries,
                }),
        )
    })
}

// ── Command encoder / submit ──

#[no_mangle]
pub extern "C" fn wgpu_shim_create_command_encoder(device: Handle) -> Handle {
    ffi!(ptr::null_mut(), unsafe {
        boxed(ShimEncoder(Some(
            obj::<ShimDevice>(device)
                .device
                .create_command_encoder(&CommandEncoderDescriptor::default()),
        )))
    })
}

#[no_mangle]
pub extern "C" fn wgpu_shim_command_encoder_finish(encoder: Handle) -> Handle {
    ffi!(ptr::null_mut(), unsafe {
        match obj_mut::<ShimEncoder>(encoder).0.take() {
            Some(enc) => boxed(ShimCommandBuffer(Some(enc.finish()))),
            None => ptr::null_mut(),
        }
    })
}

/// finish() + validation error scope in ONE call — the JS side used to pay
/// two extra FFI crossings (push_error_scope + pop_error_scope) and a 4KB
/// out-buffer per command buffer to detect invalid results. Here the scope
/// wraps the finish internally; err_type_out receives the WGPUErrorType
/// (0/1 = clean, >1 = validation error → the returned buffer is invalid and
/// must not be submitted) and the message goes into out_msg.
#[no_mangle]
pub extern "C" fn wgpu_shim_command_encoder_finish_checked(
    encoder: Handle,
    device: Handle,
    err_type_out: *mut u32,
    out_msg: *mut c_char,
    out_msg_size: i32,
) -> Handle {
    ffi!(ptr::null_mut(), unsafe {
        if !err_type_out.is_null() {
            *err_type_out = 0;
        }
        let guard = obj::<ShimDevice>(device)
            .device
            .push_error_scope(ErrorFilter::Validation);
        let enc = obj_mut::<ShimEncoder>(encoder).0.take();
        let Some(enc) = enc else {
            drop(guard);
            return ptr::null_mut();
        };
        let cb = enc.finish();
        match block_on_gpu(guard.pop()) {
            Some(None) => {
                if !err_type_out.is_null() {
                    *err_type_out = 1; // NoError
                }
            }
            Some(Some(e)) => {
                if !out_msg.is_null() && out_msg_size > 0 {
                    let msg = e.to_string();
                    let bytes = msg.as_bytes();
                    let n = bytes.len().min(out_msg_size as usize - 1);
                    ptr::copy_nonoverlapping(bytes.as_ptr(), out_msg as *mut u8, n);
                    *out_msg.add(n) = 0;
                }
                if !err_type_out.is_null() {
                    *err_type_out = enums::error_type(&e);
                }
            }
            None => {
                if !err_type_out.is_null() {
                    *err_type_out = 4; // Internal — pop timed out
                }
            }
        }
        boxed(ShimCommandBuffer(Some(cb)))
    })
}

#[no_mangle]
pub extern "C" fn wgpu_shim_queue_submit(
    queue: Handle,
    command_buffers: *const Handle,
    count: u32,
) {
    ffi!((), unsafe {
        let ptrs = flat(command_buffers, count as usize);
        let mut cmds = Vec::with_capacity(ptrs.len());
        for &p in ptrs {
            if let Some(cb) = obj_mut::<ShimCommandBuffer>(p).0.take() {
                cmds.push(cb);
            }
        }
        obj::<Queue>(queue).submit(cmds);
    });
}

// ── Render pass ──
// color attachments: 11 u32 each [viewLo, viewHi, depthSlice(0xFFFFFFFF=undef),
// resolveLo, resolveHi, loadOp, storeOp, r, g, b, a (f32 bit patterns)].
// depth attachment: 10 u32 [viewLo, viewHi, depthLoadOp, depthStoreOp,
// depthClearF32, depthReadOnly, stencilLoadOp, stencilStoreOp,
// stencilClearValue, stencilReadOnly].
// timestamp_writes: 4 u32 [qsLo, qsHi, beginIdx, endIdx] or NULL.

#[no_mangle]
pub extern "C" fn wgpu_shim_begin_render_pass(
    encoder: Handle,
    color_count: u32,
    color_attachments: *const u32,
    depth_attachment: *const u32,
    occlusion_query_set: Handle,
    timestamp_writes: *const u32,
) -> Handle {
    ffi!(ptr::null_mut(), unsafe {
        let n = color_count.min(8) as usize;
        let flat = flat(color_attachments, n * 11);
        let mut atts: Vec<Option<RenderPassColorAttachment>> = Vec::with_capacity(n);
        for i in 0..n {
            let a = &flat[i * 11..];
            let view = read_ptr(a);
            let resolve = read_ptr(&a[3..5]);
            let clear = Color {
                r: f32::from_bits(a[7]) as f64,
                g: f32::from_bits(a[8]) as f64,
                b: f32::from_bits(a[9]) as f64,
                a: f32::from_bits(a[10]) as f64,
            };
            atts.push(Some(RenderPassColorAttachment {
                view: obj::<TextureView>(view),
                depth_slice: if a[2] == 0xFFFF_FFFF {
                    None
                } else {
                    Some(a[2])
                },
                resolve_target: if resolve.is_null() {
                    None
                } else {
                    Some(obj::<TextureView>(resolve))
                },
                ops: Operations {
                    load: enums::load_op(a[5], clear),
                    store: enums::store_op(a[6]),
                },
            }));
        }

        let depth_att = if !depth_attachment.is_null() {
            let d = std::slice::from_raw_parts(depth_attachment, 10);
            let view = read_ptr(d);
            if view.is_null() {
                None
            } else {
                Some(RenderPassDepthStencilAttachment {
                    view: obj::<TextureView>(view),
                    // wgpu 30 validates that depth/stencil ops are None when
                    // the attachment format lacks that aspect. The wire
                    // protocol uses 0 for "unspecified" — map it to None
                    // (spec: absent ops are only valid without the aspect;
                    // a stencil aspect + no ops errors, as it should).
                    depth_ops: if d[2] == 0 && d[3] == 0 {
                        None
                    } else {
                        Some(Operations {
                            load: enums::depth_load_op(d[2], f32::from_bits(d[4])),
                            store: enums::store_op(d[3]),
                        })
                    },
                    stencil_ops: if d[6] == 0 && d[7] == 0 {
                        None
                    } else {
                        Some(Operations {
                            load: enums::stencil_load_op(d[6], d[8]),
                            store: enums::store_op(d[7]),
                        })
                    },
                })
            }
        } else {
            None
        };
        // depth_read_only/stencil_read_only: wgpu crate has no per-pass
        // read-only attachment flag (it's a wgpu-native extension over the
        // spec object) — the C fields are accepted but dropped.

        let ts = if !timestamp_writes.is_null() {
            let t = std::slice::from_raw_parts(timestamp_writes, 4);
            let qs = read_ptr(t);
            obj::<ShimQuerySet>(qs)
                .0
                .as_ref()
                .map(|qs| RenderPassTimestampWrites {
                    query_set: qs,
                    beginning_of_pass_write_index: if t[2] == u32::MAX { None } else { Some(t[2]) },
                    end_of_pass_write_index: if t[3] == u32::MAX { None } else { Some(t[3]) },
                })
        } else {
            None
        };

        let occ = if occlusion_query_set.is_null() {
            None
        } else {
            obj::<ShimQuerySet>(occlusion_query_set).0.as_ref()
        };

        let enc = obj_mut::<ShimEncoder>(encoder).0.as_mut().unwrap();
        let pass = enc
            .begin_render_pass(&RenderPassDescriptor {
                label: None,
                color_attachments: &atts,
                depth_stencil_attachment: depth_att,
                timestamp_writes: ts,
                occlusion_query_set: occ,
                multiview_mask: None,
            })
            .forget_lifetime();
        boxed(ShimRenderPass(Some(pass)))
    })
}

#[no_mangle]
pub extern "C" fn wgpu_shim_render_pass_set_pipeline(pass: Handle, pipeline: Handle) {
    ffi!((), unsafe {
        if let Some(p) = obj_mut::<ShimRenderPass>(pass).0.as_mut() {
            p.set_pipeline(obj::<RenderPipeline>(pipeline));
        }
    });
}

#[no_mangle]
pub extern "C" fn wgpu_shim_render_pass_set_bind_group(
    pass: Handle,
    group_index: u32,
    bind_group: Handle,
    dynamic_offsets: *const u32,
    dynamic_offset_count: u32,
) {
    ffi!((), unsafe {
        if let Some(p) = obj_mut::<ShimRenderPass>(pass).0.as_mut() {
            let offsets: &[u32] = if dynamic_offsets.is_null() {
                &[]
            } else {
                std::slice::from_raw_parts(dynamic_offsets, dynamic_offset_count as usize)
            };
            p.set_bind_group(group_index, obj::<BindGroup>(bind_group), offsets);
        }
    });
}

#[no_mangle]
pub extern "C" fn wgpu_shim_render_pass_set_vertex_buffer(
    pass: Handle,
    slot: u32,
    buffer: Handle,
    offset: u64,
    size: u64,
) {
    ffi!((), unsafe {
        if let Some(p) = obj_mut::<ShimRenderPass>(pass).0.as_mut() {
            let buf = obj::<Buffer>(buffer);
            let slice = if size == WHOLE_SIZE {
                buf.slice(offset..)
            } else {
                buf.slice(offset..offset + size)
            };
            p.set_vertex_buffer(slot, slice);
        }
    });
}

#[no_mangle]
pub extern "C" fn wgpu_shim_render_pass_set_index_buffer(
    pass: Handle,
    buffer: Handle,
    format: u32,
    offset: u64,
    size: u64,
) {
    ffi!((), unsafe {
        if let Some(p) = obj_mut::<ShimRenderPass>(pass).0.as_mut() {
            let buf = obj::<Buffer>(buffer);
            let slice = if size == WHOLE_SIZE {
                buf.slice(offset..)
            } else {
                buf.slice(offset..offset + size)
            };
            p.set_index_buffer(slice, enums::index_format(format));
        }
    });
}

#[no_mangle]
pub extern "C" fn wgpu_shim_render_pass_draw(
    pass: Handle,
    vertex_count: u32,
    instance_count: u32,
    first_vertex: u32,
    first_instance: u32,
) {
    ffi!((), unsafe {
        if let Some(p) = obj_mut::<ShimRenderPass>(pass).0.as_mut() {
            p.draw(
                first_vertex..first_vertex + vertex_count,
                first_instance..first_instance + instance_count,
            );
        }
    });
}

#[no_mangle]
pub extern "C" fn wgpu_shim_render_pass_draw_indexed(
    pass: Handle,
    index_count: u32,
    instance_count: u32,
    first_index: u32,
    base_vertex: i32,
    first_instance: u32,
) {
    ffi!((), unsafe {
        if let Some(p) = obj_mut::<ShimRenderPass>(pass).0.as_mut() {
            p.draw_indexed(
                first_index..first_index + index_count,
                base_vertex,
                first_instance..first_instance + instance_count,
            );
        }
    });
}

/// wgpu ends passes on drop — `end` drops the in-box pass; a later
/// `release_render_pass` then just frees the empty box.
#[no_mangle]
pub extern "C" fn wgpu_shim_render_pass_end(pass: Handle) {
    ffi!((), unsafe {
        obj_mut::<ShimRenderPass>(pass).0.take();
    });
}

#[no_mangle]
pub extern "C" fn wgpu_shim_render_pass_set_scissor_rect(
    pass: Handle,
    x: u32,
    y: u32,
    width: u32,
    height: u32,
) {
    ffi!((), unsafe {
        if let Some(p) = obj_mut::<ShimRenderPass>(pass).0.as_mut() {
            p.set_scissor_rect(x, y, width, height);
        }
    });
}

#[allow(clippy::too_many_arguments)]
#[no_mangle]
pub extern "C" fn wgpu_shim_render_pass_set_viewport(
    pass: Handle,
    x: f32,
    y: f32,
    width: f32,
    height: f32,
    min_depth: f32,
    max_depth: f32,
) {
    ffi!((), unsafe {
        if let Some(p) = obj_mut::<ShimRenderPass>(pass).0.as_mut() {
            p.set_viewport(x, y, width, height, min_depth, max_depth);
        }
    });
}

// ── Render pipeline ──
// color targets: 9 u32 each [format, hasBlend, colorSrc, colorDst, colorOp,
// alphaSrc, alphaDst, alphaOp, writeMask].
// depth stencil: 16 u32 [format, depthWriteEnabled(OptBool), depthCompare,
// front{compare,fail,depthFail,pass}, back{...}, readMask, writeMask,
// bias(i32 bits), biasSlope(f32 bits), biasClamp(f32 bits)].
// vertex buffers: per-buffer [stride, stepMode, attrCount] then attrCount ×
// [format, offset, shaderLocation].

#[allow(clippy::too_many_arguments)]
/// Owned form of the flat render-pipeline descriptor. Pointers into JS
/// memory are only valid for the duration of an FFI call, so the async
/// variant collects everything (cloning the Arc-backed wgpu handles, copying
/// the flat u32 blocks, owning the entry strings) on the calling thread and
/// hands this to a detached worker — wgpu has no Device::create_*_pipeline_async,
/// so "async" here means the naga validation + driver compile runs off the
/// JS thread via spawn_op.
struct OwnedRenderPipelineDesc {
    device: Device,
    pipeline_cache: Option<PipelineCache>,
    vertex_shader: ShaderModule,
    vertex_entry: String,
    fragment_shader: Option<ShaderModule>,
    fragment_entry: String,
    color_target_count: u32,
    color_targets: Vec<u32>,         // 9 u32 per target
    depth_stencil: Option<Vec<u32>>, // 16 u32
    topology: u32,
    strip_index_format: u32,
    sample_count: u32,
    layout: Option<PipelineLayout>,
    cull_mode: u32,
    front_face: u32,
    vertex_buffer_count: u32,
    vertex_buffers: Vec<u32>, // flat [stride, step, attrCount, attrs*3]*
}

#[allow(clippy::too_many_arguments)]
unsafe fn collect_render_pipeline_desc(
    device: Handle,
    vertex_shader: Handle,
    vertex_entry: *const c_char,
    fragment_shader: Handle,
    fragment_entry: *const c_char,
    color_target_count: u32,
    color_targets: *const u32,
    depth_stencil: *const u32,
    topology: u32,
    strip_index_format: u32,
    sample_count: u32,
    layout: Handle,
    cull_mode: u32,
    front_face: u32,
    vertex_buffer_count: u32,
    vertex_buffer_data: *const u32,
) -> OwnedRenderPipelineDesc {
    let shim = obj::<ShimDevice>(device);
    let pipeline_cache = shim.pipeline_cache.lock().unwrap().clone();

    // Vertex-buffer flat block — total length by walking the same
    // [stride, step, attrCount, attrs*3] layout the build pass consumes.
    let vb_n = vertex_buffer_count.min(8) as usize;
    let mut vb_len = 0usize;
    let mut cursor = vertex_buffer_data;
    if vb_n > 0 && !cursor.is_null() {
        for _ in 0..vb_n {
            let attr_count = *cursor.add(2) as usize;
            vb_len += 3 + attr_count * 3;
            cursor = cursor.add(3 + attr_count * 3);
        }
    }
    let vertex_buffers = flat(vertex_buffer_data, vb_len).to_vec();

    OwnedRenderPipelineDesc {
        device: shim.device.clone(),
        pipeline_cache,
        vertex_shader: obj::<ShaderModule>(vertex_shader).clone(),
        vertex_entry: cstr(vertex_entry),
        fragment_shader: if fragment_shader.is_null() {
            None
        } else {
            Some(obj::<ShaderModule>(fragment_shader).clone())
        },
        fragment_entry: cstr(fragment_entry),
        color_target_count,
        color_targets: flat(color_targets, color_target_count.min(8) as usize * 9).to_vec(),
        depth_stencil: if depth_stencil.is_null() {
            None
        } else {
            Some(std::slice::from_raw_parts(depth_stencil, 16).to_vec())
        },
        topology,
        strip_index_format,
        sample_count,
        layout: if layout.is_null() {
            None
        } else {
            Some(obj::<PipelineLayout>(layout).clone())
        },
        cull_mode,
        front_face,
        vertex_buffer_count,
        vertex_buffers,
    }
}

fn build_render_pipeline(d: &OwnedRenderPipelineDesc) -> Handle {
    // Vertex buffers — walked linearly, same as the C cursor loop.
    let mut vb_layouts: Vec<Option<VertexBufferLayout>> = Vec::new();
    let mut vb_attrs: Vec<Vec<VertexAttribute>> = Vec::new();
    let mut cursor = d.vertex_buffers.as_ptr();
    unsafe {
        for _ in 0..(d.vertex_buffer_count.min(8) as usize).min(d.vertex_buffers.len() / 3) {
            let attr_count = *cursor.add(2);
            cursor = cursor.add(3);
            let mut attrs = Vec::with_capacity(attr_count as usize);
            for _ in 0..attr_count {
                attrs.push(VertexAttribute {
                    format: enums::vertex_format(*cursor),
                    offset: *cursor.add(1) as u64,
                    shader_location: *cursor.add(2),
                });
                cursor = cursor.add(3);
            }
            vb_attrs.push(attrs);
        }
        // Second pass to build layouts borrowing the attr vecs.
        cursor = d.vertex_buffers.as_ptr();
        for attrs in &vb_attrs {
            let array_stride = *cursor;
            let step_mode = *cursor.add(1);
            let attr_count = *cursor.add(2);
            cursor = cursor.add(3 + attr_count as usize * 3);
            vb_layouts.push(Some(VertexBufferLayout {
                array_stride: array_stride as u64,
                step_mode: if step_mode == 1 {
                    VertexStepMode::Instance
                } else {
                    VertexStepMode::Vertex
                },
                attributes: attrs,
            }));
        }
    }

    let vertex_state = VertexState {
        module: &d.vertex_shader,
        entry_point: Some(&d.vertex_entry),
        compilation_options: PipelineCompilationOptions::default(),
        buffers: &vb_layouts,
    };

    // Color targets (max 8 MRT), blend states kept alongside.
    let nt = d.color_target_count.min(8) as usize;
    let mut targets: Vec<Option<ColorTargetState>> = Vec::with_capacity(nt);
    let mut fragment_state = None;
    if let Some(fragment_shader) = &d.fragment_shader {
        if nt > 0 {
            for i in 0..nt {
                let t = &d.color_targets[i * 9..];
                let Some(format) = enums::texture_format(t[0]) else {
                    downdraft_native_log::dd_log!(
                        error,
                        "gpu",
                        "create_render_pipeline: invalid color target format 0x{:x} at index {i}",
                        t[0]
                    );
                    return ptr::null_mut();
                };
                let blend = if t[1] != 0 {
                    Some(BlendState {
                        color: BlendComponent {
                            src_factor: enums::blend_factor(t[2]),
                            dst_factor: enums::blend_factor(t[3]),
                            operation: enums::blend_operation(t[4]),
                        },
                        alpha: BlendComponent {
                            src_factor: enums::blend_factor(t[5]),
                            dst_factor: enums::blend_factor(t[6]),
                            operation: enums::blend_operation(t[7]),
                        },
                    })
                } else {
                    None
                };
                targets.push(Some(ColorTargetState {
                    format,
                    blend,
                    write_mask: if t[8] != 0 {
                        ColorWrites::from_bits_retain(t[8])
                    } else {
                        ColorWrites::ALL
                    },
                }));
            }
            fragment_state = Some(FragmentState {
                module: fragment_shader,
                entry_point: Some(&d.fragment_entry),
                compilation_options: PipelineCompilationOptions::default(),
                targets: &targets,
            });
        }
    }

    let depth_stencil_state = match &d.depth_stencil {
        Some(ds) if ds[0] != 0 => {
            let Some(format) = enums::texture_format(ds[0]) else {
                downdraft_native_log::dd_log!(
                    error,
                    "gpu",
                    "create_render_pipeline: invalid depth format 0x{:x}",
                    ds[0]
                );
                return ptr::null_mut();
            };
            let face = |base: usize| StencilFaceState {
                compare: if ds[base] != 0 {
                    enums::compare_function(ds[base])
                } else {
                    CompareFunction::Always
                },
                fail_op: if ds[base + 1] != 0 {
                    enums::stencil_operation(ds[base + 1])
                } else {
                    StencilOperation::Keep
                },
                depth_fail_op: if ds[base + 2] != 0 {
                    enums::stencil_operation(ds[base + 2])
                } else {
                    StencilOperation::Keep
                },
                pass_op: if ds[base + 3] != 0 {
                    enums::stencil_operation(ds[base + 3])
                } else {
                    StencilOperation::Keep
                },
            };
            Some(DepthStencilState {
                format,
                // OptionalBool: 0=False, 1=True, 2=Undefined→True (wgpu-native
                // panics on Undefined-with-depth; C defaulted to True).
                depth_write_enabled: Some(ds[1] != 0),
                depth_compare: Some(if ds[2] != 0 {
                    enums::compare_function(ds[2])
                } else {
                    CompareFunction::Less
                }),
                stencil: StencilState {
                    front: face(3),
                    back: face(7),
                    read_mask: if ds[11] != 0 { ds[11] } else { 0xFFFF_FFFF },
                    write_mask: if ds[12] != 0 { ds[12] } else { 0xFFFF_FFFF },
                },
                bias: DepthBiasState {
                    constant: ds[13] as i32,
                    slope_scale: f32::from_bits(ds[14]),
                    clamp: f32::from_bits(ds[15]),
                },
            })
        }
        _ => None,
    };

    let desc = RenderPipelineDescriptor {
        label: None,
        layout: d.layout.as_ref(),
        vertex: vertex_state,
        fragment: fragment_state,
        primitive: PrimitiveState {
            topology: enums::primitive_topology(d.topology),
            strip_index_format: enums::strip_index_format(d.strip_index_format),
            front_face: if d.front_face == 0 {
                FrontFace::Ccw
            } else {
                enums::front_face(d.front_face)
            },
            cull_mode: if d.cull_mode == 0 {
                None
            } else {
                enums::cull_mode(d.cull_mode)
            },
            unclipped_depth: false,
            polygon_mode: PolygonMode::Fill,
            conservative: false,
        },
        depth_stencil: depth_stencil_state,
        multisample: MultisampleState {
            count: d.sample_count,
            mask: !0,
            alpha_to_coverage_enabled: false,
        },
        multiview_mask: None,
        cache: d.pipeline_cache.as_ref(),
    };
    boxed(d.device.create_render_pipeline(&desc))
}

#[no_mangle]
pub extern "C" fn wgpu_shim_create_render_pipeline(
    device: Handle,
    vertex_shader: Handle,
    vertex_entry: *const c_char,
    fragment_shader: Handle,
    fragment_entry: *const c_char,
    color_target_count: u32,
    color_targets: *const u32,
    depth_stencil: *const u32,
    topology: u32,
    strip_index_format: u32,
    sample_count: u32,
    layout: Handle,
    cull_mode: u32,
    front_face: u32,
    vertex_buffer_count: u32,
    vertex_buffer_data: *const u32,
) -> Handle {
    ffi!(ptr::null_mut(), unsafe {
        let owned = collect_render_pipeline_desc(
            device,
            vertex_shader,
            vertex_entry,
            fragment_shader,
            fragment_entry,
            color_target_count,
            color_targets,
            depth_stencil,
            topology,
            strip_index_format,
            sample_count,
            layout,
            cull_mode,
            front_face,
            vertex_buffer_count,
            vertex_buffer_data,
        );
        build_render_pipeline(&owned)
    })
}

/// Async variant — identical parameters, returns an op token for
/// wgpu_shim_async_poll/wgpu_shim_async_take. All JS-memory pointers are
/// consumed on the calling thread; the compile runs on a detached worker.
#[no_mangle]
pub extern "C" fn wgpu_shim_create_render_pipeline_async(
    device: Handle,
    vertex_shader: Handle,
    vertex_entry: *const c_char,
    fragment_shader: Handle,
    fragment_entry: *const c_char,
    color_target_count: u32,
    color_targets: *const u32,
    depth_stencil: *const u32,
    topology: u32,
    strip_index_format: u32,
    sample_count: u32,
    layout: Handle,
    cull_mode: u32,
    front_face: u32,
    vertex_buffer_count: u32,
    vertex_buffer_data: *const u32,
) -> u64 {
    ffi!(0, unsafe {
        let owned = collect_render_pipeline_desc(
            device,
            vertex_shader,
            vertex_entry,
            fragment_shader,
            fragment_entry,
            color_target_count,
            color_targets,
            depth_stencil,
            topology,
            strip_index_format,
            sample_count,
            layout,
            cull_mode,
            front_face,
            vertex_buffer_count,
            vertex_buffer_data,
        );
        spawn_op(move || build_render_pipeline(&owned))
    })
}

// ── Compute pipeline ──

#[no_mangle]
pub extern "C" fn wgpu_shim_create_compute_pipeline(
    device: Handle,
    shader: Handle,
    entry_point: *const c_char,
    layout: Handle,
) -> Handle {
    ffi!(ptr::null_mut(), unsafe {
        let owned = collect_compute_pipeline_desc(device, shader, entry_point, layout);
        build_compute_pipeline(&owned)
    })
}

struct OwnedComputePipelineDesc {
    device: Device,
    pipeline_cache: Option<PipelineCache>,
    shader: ShaderModule,
    entry_point: String,
    layout: Option<PipelineLayout>,
}

unsafe fn collect_compute_pipeline_desc(
    device: Handle,
    shader: Handle,
    entry_point: *const c_char,
    layout: Handle,
) -> OwnedComputePipelineDesc {
    let shim = obj::<ShimDevice>(device);
    OwnedComputePipelineDesc {
        device: shim.device.clone(),
        pipeline_cache: shim.pipeline_cache.lock().unwrap().clone(),
        shader: obj::<ShaderModule>(shader).clone(),
        entry_point: cstr(entry_point),
        layout: if layout.is_null() {
            None
        } else {
            Some(obj::<PipelineLayout>(layout).clone())
        },
    }
}

fn build_compute_pipeline(d: &OwnedComputePipelineDesc) -> Handle {
    boxed(
        d.device
            .create_compute_pipeline(&ComputePipelineDescriptor {
                label: None,
                layout: d.layout.as_ref(),
                module: &d.shader,
                entry_point: Some(&d.entry_point),
                compilation_options: PipelineCompilationOptions::default(),
                cache: d.pipeline_cache.as_ref(),
            }),
    )
}

/// Async variant — returns an op token for wgpu_shim_async_poll/take.
#[no_mangle]
pub extern "C" fn wgpu_shim_create_compute_pipeline_async(
    device: Handle,
    shader: Handle,
    entry_point: *const c_char,
    layout: Handle,
) -> u64 {
    ffi!(0, unsafe {
        let owned = collect_compute_pipeline_desc(device, shader, entry_point, layout);
        spawn_op(move || build_compute_pipeline(&owned))
    })
}

// ── Persistent pipeline cache (wgpu-native) ──
// One cache per device, attached by init and consulted by every pipeline
// create above. The JS side owns persistence: it feeds previously-saved
// bytes in at boot and reads them back out periodically/on shutdown.

/// Attach a PipelineCache to the device. `data` must be bytes from a prior
/// get_data call on this same driver. A stale or foreign blob fails
/// validation — and wgpu still returns a (now-invalid) PipelineCache object,
/// which then poisons every later pipeline create (`set_pipeline` on an
/// invalid RenderPipeline, every frame). The create is therefore wrapped in
/// a validation scope: a rejected seed is retried with no data so the device
/// still gets a live empty cache. Requires the PIPELINE_CACHE feature.
/// Returns 1 = cache attached, 2 = seed rejected (fresh empty cache attached
/// — the caller should drop the on-disk blob), 0 = no cache attached.
#[no_mangle]
pub extern "C" fn wgpu_shim_pipeline_cache_init(
    device: Handle,
    data_ptr: *const u8,
    data_len: u64,
) -> i32 {
    ffi!(0, unsafe {
        if !device_is_live(device) {
            return 0;
        }
        let shim = obj::<ShimDevice>(device);
        let data = flat(data_ptr, data_len as usize);
        let try_attach = |seed: Option<&[u8]>| -> Option<PipelineCache> {
            let guard = shim.device.push_error_scope(ErrorFilter::Validation);
            let cache = shim.device.create_pipeline_cache(&PipelineCacheDescriptor {
                label: Some("downdraft-pipeline-cache"),
                data: seed,
                fallback: true,
            });
            // A scope error means the returned cache is invalid — drop it
            // rather than store it on the device.
            match block_on_gpu(guard.pop()) {
                Some(None) => Some(cache),
                _ => None,
            }
        };
        if !data.is_empty() {
            if let Some(cache) = try_attach(Some(data)) {
                *shim.pipeline_cache.lock().unwrap() = Some(cache);
                return 1;
            }
            downdraft_native_log::dd_log!(
                warn,
                "gpu",
                "pipeline cache seed rejected (foreign device or corrupt) — starting fresh"
            );
            return match try_attach(None) {
                Some(cache) => {
                    *shim.pipeline_cache.lock().unwrap() = Some(cache);
                    2
                }
                None => 0,
            };
        }
        match try_attach(None) {
            Some(cache) => {
                *shim.pipeline_cache.lock().unwrap() = Some(cache);
                1
            }
            None => 0,
        }
    })
}

/// Byte length of the device's pipeline-cache blob, or 0 when no cache is
/// attached or the backend produced none.
#[no_mangle]
pub extern "C" fn wgpu_shim_pipeline_cache_data_size(device: Handle) -> u64 {
    ffi!(0, unsafe {
        if !device_is_live(device) {
            return 0;
        }
        obj::<ShimDevice>(device)
            .pipeline_cache
            .lock()
            .unwrap()
            .as_ref()
            .and_then(|c| c.get_data())
            .map(|d| d.len() as u64)
            .unwrap_or(0)
    })
}

/// Copy the pipeline-cache blob into `out` (capacity `cap`). Returns the
/// byte count written, or 0 when the buffer is too small — size the buffer
/// with wgpu_shim_pipeline_cache_data_size first.
#[no_mangle]
pub extern "C" fn wgpu_shim_pipeline_cache_data(device: Handle, out: *mut u8, cap: u64) -> u64 {
    ffi!(0, unsafe {
        if !device_is_live(device) {
            return 0;
        }
        let cache_guard = obj::<ShimDevice>(device).pipeline_cache.lock().unwrap();
        let Some(cache) = cache_guard.as_ref() else {
            return 0;
        };
        let Some(data) = cache.get_data() else {
            return 0;
        };
        if (cap as usize) < data.len() || out.is_null() {
            return 0;
        }
        ptr::copy_nonoverlapping(data.as_ptr(), out, data.len());
        data.len() as u64
    })
}

// ── Compute pass ──
// timestamp_writes: 4 u32 [qsLo, qsHi, beginIdx, endIdx] or NULL.

#[no_mangle]
pub extern "C" fn wgpu_shim_begin_compute_pass(
    encoder: Handle,
    timestamp_writes: *const u32,
) -> Handle {
    ffi!(ptr::null_mut(), unsafe {
        let ts = if !timestamp_writes.is_null() {
            let t = std::slice::from_raw_parts(timestamp_writes, 4);
            let qs = read_ptr(t);
            obj::<ShimQuerySet>(qs)
                .0
                .as_ref()
                .map(|qs| ComputePassTimestampWrites {
                    query_set: qs,
                    beginning_of_pass_write_index: if t[2] == u32::MAX { None } else { Some(t[2]) },
                    end_of_pass_write_index: if t[3] == u32::MAX { None } else { Some(t[3]) },
                })
        } else {
            None
        };
        let enc = obj_mut::<ShimEncoder>(encoder).0.as_mut().unwrap();
        let pass = enc
            .begin_compute_pass(&ComputePassDescriptor {
                label: None,
                timestamp_writes: ts,
            })
            .forget_lifetime();
        boxed(ShimComputePass(Some(pass)))
    })
}

#[no_mangle]
pub extern "C" fn wgpu_shim_compute_pass_set_pipeline(pass: Handle, pipeline: Handle) {
    ffi!((), unsafe {
        if let Some(p) = obj_mut::<ShimComputePass>(pass).0.as_mut() {
            p.set_pipeline(obj::<ComputePipeline>(pipeline));
        }
    });
}

#[no_mangle]
pub extern "C" fn wgpu_shim_compute_pass_set_bind_group(
    pass: Handle,
    group_index: u32,
    bind_group: Handle,
    dynamic_offsets: *const u32,
    dynamic_offset_count: u32,
) {
    ffi!((), unsafe {
        if let Some(p) = obj_mut::<ShimComputePass>(pass).0.as_mut() {
            let offsets: &[u32] = if dynamic_offsets.is_null() {
                &[]
            } else {
                std::slice::from_raw_parts(dynamic_offsets, dynamic_offset_count as usize)
            };
            p.set_bind_group(group_index, obj::<BindGroup>(bind_group), offsets);
        }
    });
}

#[no_mangle]
pub extern "C" fn wgpu_shim_compute_pass_dispatch(pass: Handle, x: u32, y: u32, z: u32) {
    ffi!((), unsafe {
        if let Some(p) = obj_mut::<ShimComputePass>(pass).0.as_mut() {
            p.dispatch_workgroups(x, y, z);
        }
    });
}

#[no_mangle]
pub extern "C" fn wgpu_shim_compute_pass_end(pass: Handle) {
    ffi!((), unsafe {
        obj_mut::<ShimComputePass>(pass).0.take();
    });
}

/// Inside-pass timestamp writes — require TIMESTAMP_QUERY_INSIDE_PASSES on
/// the device (the host requests it when the adapter supports it and the
/// device isn't a software rasterizer).
#[no_mangle]
pub extern "C" fn wgpu_shim_render_pass_write_timestamp(
    pass: Handle,
    query_set: Handle,
    query_index: u32,
) {
    ffi!((), unsafe {
        if let Some(p) = obj_mut::<ShimRenderPass>(pass).0.as_mut() {
            if let Some(qs) = obj::<ShimQuerySet>(query_set).0.as_ref() {
                p.write_timestamp(qs, query_index);
            }
        }
    });
}

#[no_mangle]
pub extern "C" fn wgpu_shim_compute_pass_write_timestamp(
    pass: Handle,
    query_set: Handle,
    query_index: u32,
) {
    ffi!((), unsafe {
        if let Some(p) = obj_mut::<ShimComputePass>(pass).0.as_mut() {
            if let Some(qs) = obj::<ShimQuerySet>(query_set).0.as_ref() {
                p.write_timestamp(qs, query_index);
            }
        }
    });
}

// ── Copies ──

unsafe fn tex_copy_info<'a>(
    texture: Handle,
    mip: u32,
    x: u32,
    y: u32,
    z: u32,
    aspect: u32,
) -> TexelCopyTextureInfo<'a> {
    TexelCopyTextureInfo {
        texture: obj::<Texture>(texture),
        mip_level: mip,
        origin: Origin3d { x, y, z },
        aspect: if aspect == 0 {
            TextureAspect::All
        } else {
            enums::texture_aspect(aspect)
        },
    }
}

unsafe fn buf_copy_info<'a>(
    buffer: Handle,
    offset: u64,
    bpr: u32,
    rpi: u32,
) -> TexelCopyBufferInfo<'a> {
    TexelCopyBufferInfo {
        buffer: obj::<Buffer>(buffer),
        layout: TexelCopyBufferLayout {
            offset,
            bytes_per_row: if bpr == 0 { None } else { Some(bpr) },
            rows_per_image: if rpi == 0 { None } else { Some(rpi) },
        },
    }
}

#[no_mangle]
pub extern "C" fn wgpu_shim_copy_buffer_to_buffer(
    encoder: Handle,
    src: Handle,
    src_offset: u64,
    dst: Handle,
    dst_offset: u64,
    size: u64,
) {
    ffi!((), unsafe {
        if let Some(e) = obj_mut::<ShimEncoder>(encoder).0.as_mut() {
            e.copy_buffer_to_buffer(
                obj::<Buffer>(src),
                src_offset,
                obj::<Buffer>(dst),
                dst_offset,
                size,
            );
        }
    });
}

#[allow(clippy::too_many_arguments)]
#[no_mangle]
pub extern "C" fn wgpu_shim_copy_texture_to_buffer(
    encoder: Handle,
    src_texture: Handle,
    src_mip_level: u32,
    src_origin_x: u32,
    src_origin_y: u32,
    src_origin_z: u32,
    src_aspect: u32,
    dst_buffer: Handle,
    dst_offset: u64,
    dst_bytes_per_row: u32,
    dst_rows_per_image: u32,
    copy_w: u32,
    copy_h: u32,
    copy_d: u32,
) {
    ffi!((), unsafe {
        if let Some(e) = obj_mut::<ShimEncoder>(encoder).0.as_mut() {
            let src = tex_copy_info(
                src_texture,
                src_mip_level,
                src_origin_x,
                src_origin_y,
                src_origin_z,
                src_aspect,
            );
            let dst = TexelCopyBufferInfo {
                buffer: obj::<Buffer>(dst_buffer),
                layout: TexelCopyBufferLayout {
                    offset: dst_offset,
                    bytes_per_row: if dst_bytes_per_row == 0 {
                        None
                    } else {
                        Some(dst_bytes_per_row)
                    },
                    rows_per_image: Some(if dst_rows_per_image == 0 {
                        copy_h
                    } else {
                        dst_rows_per_image
                    }),
                },
            };
            e.copy_texture_to_buffer(
                src,
                dst,
                Extent3d {
                    width: copy_w,
                    height: copy_h,
                    depth_or_array_layers: copy_d,
                },
            );
        }
    });
}

#[allow(clippy::too_many_arguments)]
#[no_mangle]
pub extern "C" fn wgpu_shim_copy_buffer_to_texture(
    encoder: Handle,
    src_buffer: Handle,
    src_offset: u64,
    src_bytes_per_row: u32,
    src_rows_per_image: u32,
    dst_texture: Handle,
    dst_mip_level: u32,
    dst_origin_x: u32,
    dst_origin_y: u32,
    dst_origin_z: u32,
    dst_aspect: u32,
    copy_w: u32,
    copy_h: u32,
    copy_d: u32,
) {
    ffi!((), unsafe {
        if let Some(e) = obj_mut::<ShimEncoder>(encoder).0.as_mut() {
            let src = buf_copy_info(
                src_buffer,
                src_offset,
                src_bytes_per_row,
                src_rows_per_image,
            );
            let dst = tex_copy_info(
                dst_texture,
                dst_mip_level,
                dst_origin_x,
                dst_origin_y,
                dst_origin_z,
                dst_aspect,
            );
            e.copy_buffer_to_texture(
                src,
                dst,
                Extent3d {
                    width: copy_w,
                    height: copy_h,
                    depth_or_array_layers: copy_d,
                },
            );
        }
    });
}

#[allow(clippy::too_many_arguments)]
#[no_mangle]
pub extern "C" fn wgpu_shim_copy_texture_to_texture(
    encoder: Handle,
    src_texture: Handle,
    src_mip_level: u32,
    src_origin_x: u32,
    src_origin_y: u32,
    src_origin_z: u32,
    src_aspect: u32,
    dst_texture: Handle,
    dst_mip_level: u32,
    dst_origin_x: u32,
    dst_origin_y: u32,
    dst_origin_z: u32,
    dst_aspect: u32,
    copy_w: u32,
    copy_h: u32,
    copy_d: u32,
) {
    ffi!((), unsafe {
        if let Some(e) = obj_mut::<ShimEncoder>(encoder).0.as_mut() {
            let src = tex_copy_info(
                src_texture,
                src_mip_level,
                src_origin_x,
                src_origin_y,
                src_origin_z,
                src_aspect,
            );
            let dst = tex_copy_info(
                dst_texture,
                dst_mip_level,
                dst_origin_x,
                dst_origin_y,
                dst_origin_z,
                dst_aspect,
            );
            e.copy_texture_to_texture(
                src,
                dst,
                Extent3d {
                    width: copy_w,
                    height: copy_h,
                    depth_or_array_layers: copy_d,
                },
            );
        }
    });
}

// ── Query sets ──

#[no_mangle]
pub extern "C" fn wgpu_shim_create_query_set(device: Handle, ty: u32, count: u32) -> Handle {
    ffi!(ptr::null_mut(), unsafe {
        boxed(ShimQuerySet(Some(
            obj::<ShimDevice>(device)
                .device
                .create_query_set(&QuerySetDescriptor {
                    label: None,
                    ty: enums::query_type(ty),
                    count,
                }),
        )))
    })
}

/// wgpu has no explicit query-set destroy — dropping is the destroy.
#[no_mangle]
pub extern "C" fn wgpu_shim_destroy_query_set(query_set: Handle) {
    ffi!((), unsafe {
        drop(obj_mut::<ShimQuerySet>(query_set).0.take())
    });
}

#[no_mangle]
pub extern "C" fn wgpu_shim_command_encoder_write_timestamp(
    encoder: Handle,
    query_set: Handle,
    query_index: u32,
) {
    ffi!((), unsafe {
        if let Some(e) = obj_mut::<ShimEncoder>(encoder).0.as_mut() {
            if let Some(qs) = obj::<ShimQuerySet>(query_set).0.as_ref() {
                e.write_timestamp(qs, query_index);
            }
        }
    });
}

#[no_mangle]
pub extern "C" fn wgpu_shim_resolve_query_set(
    encoder: Handle,
    query_set: Handle,
    first_query: u32,
    query_count: u32,
    dest_buffer: Handle,
    dest_offset: u64,
) {
    ffi!((), unsafe {
        if let Some(e) = obj_mut::<ShimEncoder>(encoder).0.as_mut() {
            if let Some(qs) = obj::<ShimQuerySet>(query_set).0.as_ref() {
                e.resolve_query_set(
                    qs,
                    first_query..first_query + query_count,
                    obj::<Buffer>(dest_buffer),
                    dest_offset,
                );
            }
        }
    });
}

// ── Indirect draws ──

#[no_mangle]
pub extern "C" fn wgpu_shim_render_pass_draw_indirect(pass: Handle, buffer: Handle, offset: u64) {
    ffi!((), unsafe {
        if let Some(p) = obj_mut::<ShimRenderPass>(pass).0.as_mut() {
            p.draw_indirect(obj::<Buffer>(buffer), offset);
        }
    });
}

#[no_mangle]
pub extern "C" fn wgpu_shim_render_pass_draw_indexed_indirect(
    pass: Handle,
    buffer: Handle,
    offset: u64,
) {
    ffi!((), unsafe {
        if let Some(p) = obj_mut::<ShimRenderPass>(pass).0.as_mut() {
            p.draw_indexed_indirect(obj::<Buffer>(buffer), offset);
        }
    });
}

#[no_mangle]
pub extern "C" fn wgpu_shim_compute_pass_dispatch_indirect(
    pass: Handle,
    buffer: Handle,
    offset: u64,
) {
    ffi!((), unsafe {
        if let Some(p) = obj_mut::<ShimComputePass>(pass).0.as_mut() {
            p.dispatch_workgroups_indirect(obj::<Buffer>(buffer), offset);
        }
    });
}

// ── Clear buffer / blend constant / stencil ref / occlusion ──

#[no_mangle]
pub extern "C" fn wgpu_shim_command_encoder_clear_buffer(
    encoder: Handle,
    buffer: Handle,
    offset: u64,
    size: u64,
) {
    ffi!((), unsafe {
        if let Some(e) = obj_mut::<ShimEncoder>(encoder).0.as_mut() {
            e.clear_buffer(
                obj::<Buffer>(buffer),
                offset,
                if size == WHOLE_SIZE { None } else { Some(size) },
            );
        }
    });
}

#[no_mangle]
pub extern "C" fn wgpu_shim_render_pass_set_blend_constant(
    pass: Handle,
    r: f32,
    g: f32,
    b: f32,
    a: f32,
) {
    ffi!((), unsafe {
        if let Some(p) = obj_mut::<ShimRenderPass>(pass).0.as_mut() {
            p.set_blend_constant(Color {
                r: r as f64,
                g: g as f64,
                b: b as f64,
                a: a as f64,
            });
        }
    });
}

#[no_mangle]
pub extern "C" fn wgpu_shim_render_pass_set_stencil_reference(pass: Handle, reference: u32) {
    ffi!((), unsafe {
        if let Some(p) = obj_mut::<ShimRenderPass>(pass).0.as_mut() {
            p.set_stencil_reference(reference);
        }
    });
}

#[no_mangle]
pub extern "C" fn wgpu_shim_render_pass_begin_occlusion_query(pass: Handle, query_index: u32) {
    ffi!((), unsafe {
        if let Some(p) = obj_mut::<ShimRenderPass>(pass).0.as_mut() {
            p.begin_occlusion_query(query_index);
        }
    });
}

#[no_mangle]
pub extern "C" fn wgpu_shim_render_pass_end_occlusion_query(pass: Handle) {
    ffi!((), unsafe {
        if let Some(p) = obj_mut::<ShimRenderPass>(pass).0.as_mut() {
            p.end_occlusion_query();
        }
    });
}

// ── Debug groups / markers ──

macro_rules! debug_label_fns {
    ($push:ident, $pop:ident, $marker:ident, $ty:ident, $wpush:ident, $wpop:ident, $wmarker:ident) => {
        #[no_mangle]
        pub extern "C" fn $push(pass: Handle, label: *const c_char) {
            ffi!((), unsafe {
                if let Some(p) = obj_mut::<$ty>(pass).0.as_mut() {
                    p.$wpush(&cstr(label));
                }
            });
        }
        #[no_mangle]
        pub extern "C" fn $pop(pass: Handle) {
            ffi!((), unsafe {
                if let Some(p) = obj_mut::<$ty>(pass).0.as_mut() {
                    p.$wpop();
                }
            });
        }
        #[no_mangle]
        pub extern "C" fn $marker(pass: Handle, label: *const c_char) {
            ffi!((), unsafe {
                if let Some(p) = obj_mut::<$ty>(pass).0.as_mut() {
                    p.$wmarker(&cstr(label));
                }
            });
        }
    };
}

debug_label_fns!(
    wgpu_shim_render_pass_push_debug_group,
    wgpu_shim_render_pass_pop_debug_group,
    wgpu_shim_render_pass_insert_debug_marker,
    ShimRenderPass,
    push_debug_group,
    pop_debug_group,
    insert_debug_marker
);
debug_label_fns!(
    wgpu_shim_compute_pass_push_debug_group,
    wgpu_shim_compute_pass_pop_debug_group,
    wgpu_shim_compute_pass_insert_debug_marker,
    ShimComputePass,
    push_debug_group,
    pop_debug_group,
    insert_debug_marker
);

#[no_mangle]
pub extern "C" fn wgpu_shim_command_encoder_push_debug_group(
    encoder: Handle,
    label: *const c_char,
) {
    ffi!((), unsafe {
        if let Some(e) = obj_mut::<ShimEncoder>(encoder).0.as_mut() {
            e.push_debug_group(&cstr(label));
        }
    });
}

#[no_mangle]
pub extern "C" fn wgpu_shim_command_encoder_pop_debug_group(encoder: Handle) {
    ffi!((), unsafe {
        if let Some(e) = obj_mut::<ShimEncoder>(encoder).0.as_mut() {
            e.pop_debug_group();
        }
    });
}

#[no_mangle]
pub extern "C" fn wgpu_shim_command_encoder_insert_debug_marker(
    encoder: Handle,
    label: *const c_char,
) {
    ffi!((), unsafe {
        if let Some(e) = obj_mut::<ShimEncoder>(encoder).0.as_mut() {
            e.insert_debug_marker(&cstr(label));
        }
    });
}

// ── Pass-op replay ──
// JS records every void pass op into a flat u32 stream — [opcode, args…] —
// and crosses FFI once per pass instead of once per op (the dominant FFI
// cost on Node/Deno, where a single call costs microseconds and a
// draw-heavy frame issues thousands of them). Wire layout: handles are
// lo/hi u32 pairs, f32 args are bit patterns, cstrings are
// [byteLen, bytes… padded up to u32].

mod pass_op {
    pub const SET_PIPELINE: u32 = 1;
    pub const SET_BIND_GROUP: u32 = 2;
    pub const SET_VERTEX_BUFFER: u32 = 3;
    pub const SET_INDEX_BUFFER: u32 = 4;
    pub const DRAW: u32 = 5;
    pub const DRAW_INDEXED: u32 = 6;
    pub const DRAW_INDIRECT: u32 = 7;
    pub const DRAW_INDEXED_INDIRECT: u32 = 8;
    pub const SET_VIEWPORT: u32 = 9;
    pub const SET_SCISSOR: u32 = 10;
    pub const WRITE_TIMESTAMP: u32 = 11;
    pub const PUSH_DEBUG_GROUP: u32 = 12;
    pub const POP_DEBUG_GROUP: u32 = 13;
    pub const INSERT_DEBUG_MARKER: u32 = 14;
    pub const SET_BLEND_CONSTANT: u32 = 15;
    pub const SET_STENCIL_REFERENCE: u32 = 16;
    pub const BEGIN_OCCLUSION_QUERY: u32 = 17;
    pub const END_OCCLUSION_QUERY: u32 = 18;
    pub const DISPATCH: u32 = 19;
    pub const DISPATCH_INDIRECT: u32 = 20;
}

/// Cursor over a recorded op stream — every read is bounds-checked so a
/// truncated/malformed stream stops the replay instead of reading out of
/// bounds (returns -1 to the caller).
struct OpReader<'a> {
    s: &'a [u32],
    i: usize,
}

impl<'a> OpReader<'a> {
    fn u(&mut self) -> Option<u32> {
        let v = *self.s.get(self.i)?;
        self.i += 1;
        Some(v)
    }
    fn i32(&mut self) -> Option<i32> {
        self.u().map(|v| v as i32)
    }
    fn u64(&mut self) -> Option<u64> {
        let lo = self.u()? as u64;
        let hi = self.u()? as u64;
        Some(lo | (hi << 32))
    }
    fn handle(&mut self) -> Option<Handle> {
        self.u64().map(|v| v as Handle)
    }
    fn f32(&mut self) -> Option<f32> {
        self.u().map(f32::from_bits)
    }
    /// cstring record: [byteLen, bytes… ceil(len/4) words]. Returns the raw
    /// bytes (no NUL on the wire — the label fns take &str anyway).
    fn str_bytes(&mut self) -> Option<&'a [u8]> {
        let len = self.u()? as usize;
        let words = len.div_ceil(4);
        let start = self.i;
        if start + words > self.s.len() {
            return None;
        }
        self.i += words;
        let word_start = start * 4;
        let bytes =
            unsafe { std::slice::from_raw_parts(self.s.as_ptr() as *const u8, self.s.len() * 4) };
        Some(&bytes[word_start..word_start + len])
    }
}

#[no_mangle]
pub extern "C" fn wgpu_shim_render_pass_replay(
    pass: Handle,
    stream: *const u32,
    word_count: u32,
) -> i32 {
    ffi!(-1, unsafe {
        let Some(mut p) = obj_mut::<ShimRenderPass>(pass).0.take() else {
            return -1;
        };
        // Put the pass back regardless of outcome — a replay error drops
        // the stream, not the pass.
        let status = {
            let words = flat(stream, word_count as usize);
            let mut r = OpReader { s: words, i: 0 };
            let mut status = 0;
            while r.i < r.s.len() {
                let Some(op) = r.u() else {
                    status = -1;
                    break;
                };
                let ok = (|| -> bool {
                    use pass_op::*;
                    match op {
                        SET_PIPELINE => {
                            let Some(h) = r.handle() else { return false };
                            p.set_pipeline(obj::<RenderPipeline>(h));
                        }
                        SET_BIND_GROUP => {
                            let (Some(i), Some(h), Some(n)) = (r.u(), r.handle(), r.u()) else {
                                return false;
                            };
                            let start = r.i;
                            if start + n as usize > r.s.len() {
                                return false;
                            }
                            r.i += n as usize;
                            p.set_bind_group(
                                i,
                                obj::<BindGroup>(h),
                                &r.s[start..start + n as usize],
                            );
                        }
                        SET_VERTEX_BUFFER => {
                            let (Some(s), Some(h), Some(o), Some(sz)) =
                                (r.u(), r.handle(), r.u64(), r.u64())
                            else {
                                return false;
                            };
                            let buf = obj::<Buffer>(h);
                            p.set_vertex_buffer(
                                s,
                                if sz == WHOLE_SIZE {
                                    buf.slice(o..)
                                } else {
                                    buf.slice(o..o + sz)
                                },
                            );
                        }
                        SET_INDEX_BUFFER => {
                            let (Some(h), Some(f), Some(o), Some(sz)) =
                                (r.handle(), r.u(), r.u64(), r.u64())
                            else {
                                return false;
                            };
                            let buf = obj::<Buffer>(h);
                            p.set_index_buffer(
                                if sz == WHOLE_SIZE {
                                    buf.slice(o..)
                                } else {
                                    buf.slice(o..o + sz)
                                },
                                enums::index_format(f),
                            );
                        }
                        DRAW => {
                            let (Some(vc), Some(ic), Some(fv), Some(fi)) =
                                (r.u(), r.u(), r.u(), r.u())
                            else {
                                return false;
                            };
                            p.draw(fv..fv + vc, fi..fi + ic);
                        }
                        DRAW_INDEXED => {
                            let (Some(ic), Some(iic), Some(fi), Some(bv), Some(fin)) =
                                (r.u(), r.u(), r.u(), r.i32(), r.u())
                            else {
                                return false;
                            };
                            p.draw_indexed(fi..fi + ic, bv, fin..fin + iic);
                        }
                        DRAW_INDIRECT => {
                            let (Some(h), Some(o)) = (r.handle(), r.u64()) else {
                                return false;
                            };
                            p.draw_indirect(obj::<Buffer>(h), o);
                        }
                        DRAW_INDEXED_INDIRECT => {
                            let (Some(h), Some(o)) = (r.handle(), r.u64()) else {
                                return false;
                            };
                            p.draw_indexed_indirect(obj::<Buffer>(h), o);
                        }
                        SET_VIEWPORT => {
                            let (Some(x), Some(y), Some(w), Some(h), Some(mn), Some(mx)) =
                                (r.f32(), r.f32(), r.f32(), r.f32(), r.f32(), r.f32())
                            else {
                                return false;
                            };
                            p.set_viewport(x, y, w, h, mn, mx);
                        }
                        SET_SCISSOR => {
                            let (Some(x), Some(y), Some(w), Some(h)) = (r.u(), r.u(), r.u(), r.u())
                            else {
                                return false;
                            };
                            p.set_scissor_rect(x, y, w, h);
                        }
                        WRITE_TIMESTAMP => {
                            let (Some(qs), Some(qi)) = (r.handle(), r.u()) else {
                                return false;
                            };
                            if let Some(q) = obj::<ShimQuerySet>(qs).0.as_ref() {
                                p.write_timestamp(q, qi);
                            }
                        }
                        PUSH_DEBUG_GROUP => {
                            let Some(b) = r.str_bytes() else { return false };
                            p.push_debug_group(std::str::from_utf8(b).unwrap_or(""));
                        }
                        POP_DEBUG_GROUP => p.pop_debug_group(),
                        INSERT_DEBUG_MARKER => {
                            let Some(b) = r.str_bytes() else { return false };
                            p.insert_debug_marker(std::str::from_utf8(b).unwrap_or(""));
                        }
                        SET_BLEND_CONSTANT => {
                            let (Some(rr), Some(g), Some(b), Some(a)) =
                                (r.f32(), r.f32(), r.f32(), r.f32())
                            else {
                                return false;
                            };
                            p.set_blend_constant(Color {
                                r: rr as f64,
                                g: g as f64,
                                b: b as f64,
                                a: a as f64,
                            });
                        }
                        SET_STENCIL_REFERENCE => {
                            let Some(v) = r.u() else { return false };
                            p.set_stencil_reference(v);
                        }
                        BEGIN_OCCLUSION_QUERY => {
                            let Some(qi) = r.u() else { return false };
                            p.begin_occlusion_query(qi);
                        }
                        END_OCCLUSION_QUERY => p.end_occlusion_query(),
                        _ => return false,
                    }
                    true
                })();
                if !ok {
                    status = -1;
                    break;
                }
            }
            status
        };
        obj_mut::<ShimRenderPass>(pass).0 = Some(p);
        status
    })
}

#[cfg(test)]
mod op_reader_tests {
    use super::*;

    #[test]
    fn op_reader_decodes_wire_primitives() {
        // [handle lo/hi] [u64 lo/hi] [f32 bits] [cstr: len=3 "abc" + pad]
        let abc: &[u8; 4] = b"abc\0";
        let abc_word = u32::from_le_bytes(*abc);
        let s: Vec<u32> = vec![
            0xAAAA_AAAA,
            0x0000_0001, // handle 0x1_AAAA_AAAA
            0xFFFF_FFFF,
            0xFFFF_FFFF, // u64::MAX (WHOLE_SIZE)
            0x3F80_0000, // f32 1.0
            3,
            abc_word, // cstr "abc" (len 3, one padded word)
        ];
        let mut r = OpReader { s: &s, i: 0 };
        assert_eq!(r.handle(), Some(0x1_AAAA_AAAAusize as Handle));
        assert_eq!(r.u64(), Some(u64::MAX));
        assert_eq!(r.f32(), Some(1.0));
        assert_eq!(r.str_bytes(), Some(&b"abc"[..]));
        assert_eq!(r.i, s.len());
        // Reads past the end fail cleanly rather than over-reading.
        assert_eq!(r.u(), None);
    }

    #[test]
    fn op_reader_rejects_truncated_cstr() {
        let s: Vec<u32> = vec![10, 0x4141_4141]; // len=10 but only one word follows
        let mut r = OpReader { s: &s, i: 0 };
        assert_eq!(r.str_bytes(), None);
    }
}

#[no_mangle]
pub extern "C" fn wgpu_shim_compute_pass_replay(
    pass: Handle,
    stream: *const u32,
    word_count: u32,
) -> i32 {
    ffi!(-1, unsafe {
        let Some(mut p) = obj_mut::<ShimComputePass>(pass).0.take() else {
            return -1;
        };
        let status = {
            let words = flat(stream, word_count as usize);
            let mut r = OpReader { s: words, i: 0 };
            let mut status = 0;
            while r.i < r.s.len() {
                let Some(op) = r.u() else {
                    status = -1;
                    break;
                };
                let ok = (|| -> bool {
                    use pass_op::*;
                    match op {
                        SET_PIPELINE => {
                            let Some(h) = r.handle() else { return false };
                            p.set_pipeline(obj::<ComputePipeline>(h));
                        }
                        SET_BIND_GROUP => {
                            let (Some(i), Some(h), Some(n)) = (r.u(), r.handle(), r.u()) else {
                                return false;
                            };
                            let start = r.i;
                            if start + n as usize > r.s.len() {
                                return false;
                            }
                            r.i += n as usize;
                            p.set_bind_group(
                                i,
                                obj::<BindGroup>(h),
                                &r.s[start..start + n as usize],
                            );
                        }
                        DISPATCH => {
                            let (Some(x), Some(y), Some(z)) = (r.u(), r.u(), r.u()) else {
                                return false;
                            };
                            p.dispatch_workgroups(x, y, z);
                        }
                        DISPATCH_INDIRECT => {
                            let (Some(h), Some(o)) = (r.handle(), r.u64()) else {
                                return false;
                            };
                            p.dispatch_workgroups_indirect(obj::<Buffer>(h), o);
                        }
                        WRITE_TIMESTAMP => {
                            let (Some(qs), Some(qi)) = (r.handle(), r.u()) else {
                                return false;
                            };
                            if let Some(q) = obj::<ShimQuerySet>(qs).0.as_ref() {
                                p.write_timestamp(q, qi);
                            }
                        }
                        PUSH_DEBUG_GROUP => {
                            let Some(b) = r.str_bytes() else { return false };
                            p.push_debug_group(std::str::from_utf8(b).unwrap_or(""));
                        }
                        POP_DEBUG_GROUP => p.pop_debug_group(),
                        INSERT_DEBUG_MARKER => {
                            let Some(b) = r.str_bytes() else { return false };
                            p.insert_debug_marker(std::str::from_utf8(b).unwrap_or(""));
                        }
                        _ => return false,
                    }
                    true
                })();
                if !ok {
                    status = -1;
                    break;
                }
            }
            status
        };
        obj_mut::<ShimComputePass>(pass).0 = Some(p);
        status
    })
}

// ── Error scopes ──

#[no_mangle]
pub extern "C" fn wgpu_shim_device_push_error_scope(device: Handle, filter: u32) {
    ffi!((), unsafe {
        let guard = obj::<ShimDevice>(device)
            .device
            .push_error_scope(enums::error_filter(filter));
        ERROR_SCOPES.with(|s| {
            s.borrow_mut()
                .entry(device as usize)
                .or_default()
                .push(guard);
        });
    });
}

/// Returns WGPUErrorType (1=NoError … 5=Unknown); 0 only on a popped-empty
/// stack. Message copied into out_msg.
#[no_mangle]
pub extern "C" fn wgpu_shim_device_pop_error_scope(
    device: Handle,
    out_msg: *mut c_char,
    out_msg_size: i32,
) -> u32 {
    ffi!(0, unsafe {
        let guard = ERROR_SCOPES.with(|s| {
            s.borrow_mut()
                .get_mut(&(device as usize))
                .and_then(|v| v.pop())
        });
        let Some(guard) = guard else {
            return 0;
        };
        // Drive the pop future to completion while pumping the instance —
        // same spin as the C shim's wgpuInstanceProcessEvents loop.
        let result = block_on_gpu(guard.pop());
        match result {
            Some(None) => 1, // NoError
            Some(Some(e)) => {
                if !out_msg.is_null() && out_msg_size > 0 {
                    let msg = e.to_string();
                    let bytes = msg.as_bytes();
                    let n = bytes.len().min(out_msg_size as usize - 1);
                    ptr::copy_nonoverlapping(bytes.as_ptr(), out_msg as *mut u8, n);
                    *out_msg.add(n) = 0;
                }
                enums::error_type(&e)
            }
            // Timed out waiting for the GPU — report an internal error with
            // a synthetic message rather than wedging the caller.
            None => {
                if !out_msg.is_null() && out_msg_size > 0 {
                    let msg = b"pop_error_scope timed out (GPU queue hung or device lost)";
                    let n = msg.len().min(out_msg_size as usize - 1);
                    ptr::copy_nonoverlapping(msg.as_ptr(), out_msg as *mut u8, n);
                    *out_msg.add(n) = 0;
                }
                4 // Internal
            }
        }
    })
}

// ── Limits / features ──

#[no_mangle]
pub extern "C" fn wgpu_shim_adapter_get_limits(adapter: Handle, out_buffer: *mut u8) -> i32 {
    ffi!(1, unsafe {
        let limits = obj::<Adapter>(adapter).limits();
        let buf = std::slice::from_raw_parts_mut(out_buffer, 8 + 36 * 4);
        buf.fill(0);
        enums::write_limits(&limits, buf);
        0
    })
}

#[no_mangle]
pub extern "C" fn wgpu_shim_device_get_limits(device: Handle, out_buffer: *mut u8) -> i32 {
    ffi!(1, unsafe {
        let limits = obj::<ShimDevice>(device).device.limits();
        let buf = std::slice::from_raw_parts_mut(out_buffer, 8 + 36 * 4);
        buf.fill(0);
        enums::write_limits(&limits, buf);
        0
    })
}

fn write_features(features: Features, out: *mut u32, max_count: u32) -> u32 {
    let wire = enums::features_to_wire(features);
    if !out.is_null() && max_count > 0 {
        let dst = unsafe { std::slice::from_raw_parts_mut(out, max_count as usize) };
        let n = wire.len().min(dst.len());
        dst[..n].copy_from_slice(&wire[..n]);
    }
    wire.len() as u32
}

#[no_mangle]
pub extern "C" fn wgpu_shim_adapter_get_features(adapter: Handle, out: *mut u32, max: u32) -> u32 {
    ffi!(0, unsafe {
        write_features(obj::<Adapter>(adapter).features(), out, max)
    })
}

#[no_mangle]
pub extern "C" fn wgpu_shim_device_get_features(device: Handle, out: *mut u32, max: u32) -> u32 {
    ffi!(0, unsafe {
        write_features(obj::<ShimDevice>(device).device.features(), out, max)
    })
}

fn json_escape(s: &str, out: &mut String) {
    out.push('"');
    for c in s.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out.push('"');
}

/// Serializes wgpu::AdapterInfo as JSON into out_buf (NUL-terminated).
/// Returns bytes written excluding NUL; 0 on failure or too-small buffer.
/// Callers pass a fixed buffer — info strings are short (<< 1 KiB).
#[no_mangle]
pub extern "C" fn wgpu_shim_adapter_get_info(
    adapter: Handle,
    out_buf: *mut c_char,
    out_size: i32,
) -> i32 {
    ffi!(0, unsafe {
        if out_buf.is_null() || out_size <= 0 {
            return 0;
        }
        let info = obj::<Adapter>(adapter).get_info();
        let device_type = match info.device_type {
            DeviceType::IntegratedGpu => "integrated-gpu",
            DeviceType::DiscreteGpu => "discrete-gpu",
            DeviceType::VirtualGpu => "virtual-gpu",
            DeviceType::Cpu => "cpu",
            _ => "other",
        };
        let backend = format!("{:?}", info.backend).to_lowercase();
        let (mut name, mut driver, mut driver_info) = (String::new(), String::new(), String::new());
        json_escape(&info.name, &mut name);
        json_escape(&info.driver, &mut driver);
        json_escape(&info.driver_info, &mut driver_info);
        let json = format!(
            "{{\"name\":{name},\"vendor\":{},\"device\":{},\"deviceType\":\"{device_type}\",\"backend\":\"{backend}\",\"driver\":{driver},\"driverInfo\":{driver_info}}}",
            info.vendor, info.device,
        );
        let bytes = json.as_bytes();
        if out_size as usize <= bytes.len() {
            return 0;
        }
        ptr::copy_nonoverlapping(bytes.as_ptr(), out_buf as *mut u8, bytes.len());
        *out_buf.add(bytes.len()) = 0;
        bytes.len() as i32
    })
}

// ── Queue onSubmittedWorkDone ──

#[no_mangle]
pub extern "C" fn wgpu_shim_queue_on_submitted_work_done(queue: Handle) {
    ffi!((), unsafe {
        let (tx, rx) = std::sync::mpsc::channel();
        obj::<Queue>(queue).on_submitted_work_done(move || {
            let _ = tx.send(());
        });
        pump_until(&rx);
    });
}

// ── Surface ──

/// Created by dd_window_create_wgpu_surface (window/mod.rs) via
/// [`create_surface_for_window`].
pub(crate) fn create_surface_for_window(
    instance: Handle,
    window: std::sync::Arc<dyn winit::window::Window>,
) -> Handle {
    if instance.is_null() {
        return ptr::null_mut();
    }
    #[cfg(target_os = "android")]
    {
        use raw_window_handle::{HasDisplayHandle, HasWindowHandle};
        let wh = window.window_handle().map(|h| h.as_raw());
        let dh = window.display_handle().map(|h| h.as_raw());
        downdraft_native_log::dd_log!(
            debug,
            "gpu",
            "create_surface: window_handle={wh:?} display_handle={dh:?}"
        );
        android_segv_probe::install();
    }
    let instance = unsafe { obj::<Instance>(instance) };
    match instance.create_surface(window) {
        Ok(s) => {
            let h = boxed(s);
            G_LIVE_SURFACES.lock().unwrap().insert(h as usize);
            h
        }
        Err(e) => {
            downdraft_native_log::dd_log!(error, "gpu", "surface creation failed: {e}");
            ptr::null_mut()
        }
    }
}

/// One-shot SIGSEGV reporter (diagnostic): logs si_addr/si_code for faults
/// inside the wgpu surface-creation call, then re-raises as SIG_DFL.
#[cfg(target_os = "android")]
mod android_segv_probe {
    use std::ffi::{c_char, c_int};

    extern "C" {
        fn __android_log_write(prio: c_int, tag: *const c_char, text: *const c_char) -> c_int;
    }

    unsafe extern "C" fn handler(sig: c_int, info: *mut libc::siginfo_t, ctx: *mut libc::c_void) {
        let code = unsafe { (*info).si_code };
        let addr = unsafe { (*info).si_addr() } as usize;
        // ucontext_t → uc_mcontext (arch layout differs: arm64 has
        // pc/sp/regs[], x86_64 a gregs[] array indexed by REG_*).
        let (pc, sp, x1) = unsafe {
            let uc = ctx as *const libc::ucontext_t;
            let mc = &(*uc).uc_mcontext;
            #[cfg(target_arch = "aarch64")]
            {
                (mc.pc as usize, mc.sp as usize, mc.regs[1] as usize)
            }
            #[cfg(target_arch = "x86_64")]
            {
                (
                    mc.gregs[libc::REG_RIP as usize] as usize,
                    mc.gregs[libc::REG_RSP as usize] as usize,
                    mc.gregs[libc::REG_RDI as usize] as usize,
                )
            }
        };
        // Async-signal-unsafe formatting is fine — we re-raise and die anyway.
        let msg = std::ffi::CString::new(format!(
            "segv probe: sig={sig} code={code} addr={addr:#x} pc={pc:#x} sp={sp:#x} x1={x1:#x}"
        ))
        .unwrap();
        unsafe {
            __android_log_write(6, c"downdraft".as_ptr(), msg.as_ptr());
            libc::signal(sig, libc::SIG_DFL);
            libc::raise(sig);
        }
    }

    pub(super) fn install() {
        unsafe {
            let mut sa: libc::sigaction = std::mem::zeroed();
            sa.sa_sigaction = handler as usize;
            sa.sa_flags = libc::SA_SIGINFO | libc::SA_RESETHAND;
            libc::sigemptyset(&mut sa.sa_mask);
            libc::sigaction(libc::SIGSEGV, &sa, std::ptr::null_mut());
        }
    }
}

#[no_mangle]
pub extern "C" fn wgpu_shim_surface_configure(
    surface: Handle,
    device: Handle,
    format: u32,
    usage: u32,
    width: u32,
    height: u32,
    present_mode: u32,
) {
    ffi!((), unsafe {
        let Some(format) = enums::texture_format(format) else {
            downdraft_native_log::dd_log!(
                error,
                "gpu",
                "surface_configure: invalid texture format 0x{format:x}"
            );
            return;
        };
        if !surface_is_live(surface) {
            downdraft_native_log::dd_log!(
                error,
                "gpu",
                "surface_configure: stale surface handle {surface:p}"
            );
            return;
        }
        // Drop any stashed frame first — configure() panics while a
        // SurfaceTexture is alive.
        G_SURFACE_TEXTURES
            .lock()
            .unwrap()
            .remove(&(surface as usize));
        let dev = obj::<ShimDevice>(device);
        // Clamp the requested usage to what the surface actually offers —
        // reduced-feature backends (GLES/virgl) commonly expose only
        // COLOR_TARGET, and configure() validates hard against the caps.
        let caps = obj::<Surface>(surface).get_capabilities(&dev.adapter);
        let mut usage_bits = TextureUsages::from_bits_retain(usage) & caps.usages;
        if usage_bits.is_empty() {
            usage_bits = caps.usages;
        }
        if usage_bits != TextureUsages::from_bits_retain(usage) {
            downdraft_native_log::dd_log!(
                warn,
                "gpu",
                "surface_configure: usage {usage:#x} clamped to {:?} by surface caps",
                usage_bits
            );
        }
        obj::<Surface>(surface).configure(
            &dev.device,
            &SurfaceConfiguration {
                usage: usage_bits,
                format,
                // Transient 0-size windows must never reach the HAL (same
                // guard as the C shim).
                width: width.max(1),
                height: height.max(1),
                present_mode: enums::present_mode(present_mode),
                desired_maximum_frame_latency: 2,
                alpha_mode: CompositeAlphaMode::Auto,
                view_formats: vec![],
                color_space: SurfaceColorSpace::Auto,
            },
        );
        // Only reachable when configure() didn't panic — a panicked
        // configure leaves the surface unconfigured and the acquire guard
        // below keeps it out of wgpu.
        G_CONFIGURED_SURFACES
            .lock()
            .unwrap()
            .insert(surface as usize);
        G_SURFACE_QUEUES
            .lock()
            .unwrap()
            .insert(surface as usize, dev.queue.clone());
    });
}

/// WGPUSurfaceGetCurrentTextureStatus values: SuccessOptimal=1,
/// SuccessSuboptimal=2, Timeout=3, Outdated=4, Lost=5, Error=6,
/// Occluded=0x30001 (native ext). *texture_out receives a Texture handle.
#[no_mangle]
pub extern "C" fn wgpu_shim_surface_get_current_texture(
    surface: Handle,
    texture_out: *mut Handle,
) -> i32 {
    ffi!(6, unsafe {
        if !texture_out.is_null() {
            *texture_out = ptr::null_mut();
        }
        // wgpu panics on get_current_texture for a never-configured (or
        // failed-configure) surface. Check our own bookkeeping first and
        // report Error instead of unwinding through the panic hook.
        if !G_CONFIGURED_SURFACES
            .lock()
            .unwrap()
            .contains(&(surface as usize))
        {
            return 6;
        }
        let result = obj::<Surface>(surface).get_current_texture();
        let (st, status) = match result {
            CurrentSurfaceTexture::Success(st) => (Some(st), 1),
            CurrentSurfaceTexture::Suboptimal(st) => (Some(st), 2),
            CurrentSurfaceTexture::Timeout => (None, 3),
            CurrentSurfaceTexture::Outdated => (None, 4),
            CurrentSurfaceTexture::Lost => (None, 5),
            CurrentSurfaceTexture::Occluded => (None, 0x0003_0001),
            _ => (None, 6), // Validation and anything new
        };
        if let Some(st) = st {
            if !texture_out.is_null() {
                *texture_out = boxed(st.texture.clone());
            }
            G_SURFACE_TEXTURES
                .lock()
                .unwrap()
                .insert(surface as usize, st);
        }
        status
    })
}

#[no_mangle]
pub extern "C" fn wgpu_shim_surface_present(surface: Handle) {
    ffi!((), {
        if let Some(st) = G_SURFACE_TEXTURES
            .lock()
            .unwrap()
            .remove(&(surface as usize))
        {
            let queue = G_SURFACE_QUEUES
                .lock()
                .unwrap()
                .get(&(surface as usize))
                .cloned();
            match queue {
                Some(q) => q.present(st),
                None => downdraft_native_log::dd_log!(
                    error,
                    "gpu",
                    "surface_present: no queue for surface {surface:p}"
                ),
            }
        }
    });
}

/// wgpu's Surface has no public unconfigure — the config is dropped when the
/// surface is released, and a later configure() replaces it. The one hazard
/// (configure panicking while a frame is held) is handled in
/// surface_configure.
#[no_mangle]
pub extern "C" fn wgpu_shim_surface_unconfigure(surface: Handle) {
    ffi!((), {
        G_SURFACE_TEXTURES
            .lock()
            .unwrap()
            .remove(&(surface as usize));
        G_CONFIGURED_SURFACES
            .lock()
            .unwrap()
            .remove(&(surface as usize));
        G_SURFACE_QUEUES.lock().unwrap().remove(&(surface as usize));
    });
}

/// WGPUTextureFormat_BGRA8Unorm = 27.
#[no_mangle]
pub extern "C" fn wgpu_shim_get_preferred_format() -> u32 {
    ffi!(27, { 27 })
}

/// Pick a surface-supported format: returns the first `candidates` entry
/// present in `surface.get_capabilities(adapter).formats`, else the caps'
/// own first format (wgpu's preferred ordering), else 0. The global
/// `get_preferred_format` bakes the desktop default (Bgra8) — Android
/// surfaces commonly offer only Rgba variants, so configure must pick
/// from the actual caps or validation rejects it.
#[no_mangle]
pub extern "C" fn wgpu_shim_surface_pick_format(
    surface: Handle,
    adapter: Handle,
    candidates: *const u32,
    count: usize,
) -> u32 {
    ffi!(0, unsafe {
        if adapter.is_null() {
            downdraft_native_log::dd_log!(error, "gpu", "surface_pick_format: null adapter");
            return 0;
        }
        if !surface_is_live(surface) {
            downdraft_native_log::dd_log!(
                error,
                "gpu",
                "surface_pick_format: stale surface handle {surface:p}"
            );
            return 0;
        }
        let caps = obj::<Surface>(surface).get_capabilities(obj::<Adapter>(adapter));
        for i in 0..count {
            let code = *candidates.add(i);
            if let Some(f) = enums::texture_format(code) {
                if caps.formats.contains(&f) {
                    return code;
                }
            }
        }
        // No candidate matched — report the surface's own first choice. The
        // enum table has no reverse map, so scan the code space for the
        // format (called once per surface, so the linear scan is fine).
        match caps.formats.first() {
            Some(f) => (0u32..1024)
                .find(|c| enums::texture_format(*c) == Some(*f))
                .unwrap_or(0),
            None => {
                // GLES surfaces can legitimately report an empty format list
                // (caps probing isn't implemented for every EGL path) — return
                // the caller's first parseable candidate and let configure()
                // validate rather than hard-failing surface setup here.
                for i in 0..count {
                    let code = *candidates.add(i);
                    if enums::texture_format(code).is_some() {
                        downdraft_native_log::dd_log!(
                            warn,
                            "gpu",
                            "surface_pick_format: empty caps — using first candidate {code}"
                        );
                        return code;
                    }
                }
                0
            }
        }
    })
}

// ── Release ──

macro_rules! release_fn {
    ($name:ident, $ty:ty) => {
        #[no_mangle]
        pub extern "C" fn $name(p: Handle) {
            ffi!((), unsafe { release::<$ty>(p) });
        }
    };
}

release_fn!(wgpu_shim_release_buffer, Buffer);
release_fn!(wgpu_shim_release_texture, Texture);
release_fn!(wgpu_shim_release_texture_view, TextureView);
release_fn!(wgpu_shim_release_sampler, Sampler);
release_fn!(wgpu_shim_release_bind_group, BindGroup);
release_fn!(wgpu_shim_release_bind_group_layout, BindGroupLayout);
release_fn!(wgpu_shim_release_pipeline_layout, PipelineLayout);
release_fn!(wgpu_shim_release_render_pipeline, RenderPipeline);
release_fn!(wgpu_shim_release_compute_pipeline, ComputePipeline);
release_fn!(wgpu_shim_release_shader_module, ShaderModule);
release_fn!(wgpu_shim_release_command_buffer, ShimCommandBuffer);
release_fn!(wgpu_shim_release_command_encoder, ShimEncoder);
release_fn!(wgpu_shim_release_adapter, Adapter);
release_fn!(wgpu_shim_release_render_pass, ShimRenderPass);
release_fn!(wgpu_shim_release_compute_pass, ShimComputePass);
release_fn!(wgpu_shim_release_queue, Queue);
release_fn!(wgpu_shim_release_query_set, ShimQuerySet);

#[no_mangle]
pub extern "C" fn wgpu_shim_release_device(p: Handle) {
    ffi!((), unsafe {
        // Remove from the live set BEFORE freeing — a concurrent cache read
        // that passes the membership check must not race the drop.
        if !G_LIVE_DEVICES.lock().unwrap().remove(&(p as usize)) {
            if !p.is_null() {
                downdraft_native_log::dd_log!(
                    warn,
                    "gpu",
                    "release_device: stale or double release {p:p}"
                );
            }
            return;
        }
        vello::release_renderer_for(p as usize);
        release::<ShimDevice>(p)
    });
}

#[no_mangle]
pub extern "C" fn wgpu_shim_release_instance(p: Handle) {
    ffi!((), unsafe {
        release::<Instance>(p);
        G_INSTANCES
            .lock()
            .unwrap()
            .retain(|(h, _)| *h != p as usize);
    });
}

#[no_mangle]
pub extern "C" fn wgpu_shim_release_surface(p: Handle) {
    ffi!((), {
        G_SURFACE_TEXTURES.lock().unwrap().remove(&(p as usize));
        G_CONFIGURED_SURFACES.lock().unwrap().remove(&(p as usize));
        G_SURFACE_QUEUES.lock().unwrap().remove(&(p as usize));
        if !G_LIVE_SURFACES.lock().unwrap().remove(&(p as usize)) {
            if !p.is_null() {
                downdraft_native_log::dd_log!(
                    warn,
                    "gpu",
                    "release_surface: stale or double release {p:p}"
                );
            }
            return;
        }
        #[cfg(target_os = "android")]
        crate::window::android::defer_surface_release(p as usize);
        #[cfg(not(target_os = "android"))]
        unsafe {
            release::<Surface>(p)
        };
    });
}

/// The real wgpu::Surface drop, invoked on the app thread by
/// window::android::drain_surface_releases. vkDestroySurfaceKHR tears down
/// the ANativeWindow's BLASTBufferQueue, whose TransactionHangCallback deleter
/// calls AttachCurrentThread — ART's InitStackHwm can't locate Rust-spawned
/// thread stacks and aborts, so the drop must run on the JVM-attached app
/// thread rather than the node thread that issued release_surface.
#[cfg(target_os = "android")]
pub(crate) fn release_surface_sync(p: Handle) {
    unsafe { release::<Surface>(p) }
}
