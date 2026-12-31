//! Windows/macOS AccessKit adapters for the primary window.
//!
//! Unlike Linux AT-SPI — intentionally isolated in the optional
//! `downdraft_accessibility` cdylib because it pulls zbus — UIA and
//! NSAccessibility must subclass the window before it is first shown. That
//! install can only happen inside the core windowing crate, so these backends
//! live here while preserving the companion cdylib's serialized TreeUpdate /
//! polled-event ABI exactly.

use accesskit::{ActionHandler, ActionRequest, ActivationHandler, TreeUpdate};
use serde_json::json;
use std::cell::RefCell;
use std::collections::VecDeque;
use std::ffi::c_int;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, Mutex, OnceLock, Weak,
};

const ERR_ARGS: c_int = -1;
const ERR_PARSE: c_int = -2;
const ERR_INTERNAL: c_int = -4;

fn ffi<T>(default: T, f: impl FnOnce() -> T) -> T {
    std::panic::catch_unwind(std::panic::AssertUnwindSafe(f)).unwrap_or(default)
}

unsafe fn read_bytes<'a>(ptr: *const u8, len: usize) -> Option<&'a [u8]> {
    if ptr.is_null() && len > 0 {
        return None;
    }
    if len == 0 {
        return Some(&[]);
    }
    Some(unsafe { std::slice::from_raw_parts(ptr, len) })
}

#[derive(Default)]
struct EventQueue {
    events: Mutex<VecDeque<String>>,
}

impl EventQueue {
    fn push(&self, event: String) {
        if let Ok(mut q) = self.events.lock() {
            if q.len() >= 256 {
                q.pop_front();
            }
            q.push_back(event);
        }
    }

    fn drain_json(&self) -> Option<Vec<u8>> {
        let mut q = self.events.lock().ok()?;
        if q.is_empty() {
            return None;
        }
        let mut out = Vec::new();
        out.push(b'[');
        let mut first = true;
        while let Some(ev) = q.pop_front() {
            if !first {
                out.push(b',');
            }
            first = false;
            out.extend_from_slice(ev.as_bytes());
        }
        out.push(b']');
        Some(out)
    }
}

/// Process-wide event hub. Platform callbacks broadcast to every live FFI
/// client queue; action events that happen before a client exists are dropped
/// because there is no meaningful consumer for them. Activation is different:
/// it is window-lifetime state and is tracked separately below so a later
/// html-ui/host generation can reconnect.
struct EventHub {
    clients: Mutex<Vec<Weak<EventQueue>>>,
}

impl EventHub {
    fn broadcast(&self, event: String) {
        if let Ok(mut clients) = self.clients.lock() {
            clients.retain(|weak| {
                if let Some(queue) = weak.upgrade() {
                    queue.push(event.clone());
                    true
                } else {
                    false
                }
            });
        }
    }

    fn register(&self) -> Arc<EventQueue> {
        let queue = Arc::new(EventQueue::default());
        if let Ok(mut clients) = self.clients.lock() {
            clients.push(Arc::downgrade(&queue));
        }
        queue
    }
}

fn event_hub() -> &'static EventHub {
    static HUB: OnceLock<EventHub> = OnceLock::new();
    HUB.get_or_init(|| EventHub {
        clients: Mutex::new(Vec::new()),
    })
}

/// Whether a platform adapter was successfully subclassed for the current
/// primary window. Backend availability is therefore truthful instead of
/// merely reporting that compilation included the backend.
static ADAPTER_INSTALLED: AtomicBool = AtomicBool::new(false);

/// UIA/NSAccessibility activation is process/window-lifetime state, but FFI
/// clients are not: an HMR or host restart can destroy the JS-side client
/// while the window-lived adapter stays active. Remember the one-shot
/// activation request so a later client can synthesize it; treating the
/// original one-shot callback as the only record would make reconnecting
/// clients permanently invisible after the first consumer drained the event.
static ACTIVATION_REQUESTED: AtomicBool = AtomicBool::new(false);

fn initial_tree_event_json() -> String {
    json!({ "type": "initialTreeRequested" }).to_string()
}

struct QueuedActivationHandler;

impl ActivationHandler for QueuedActivationHandler {
    fn request_initial_tree(&mut self) -> Option<TreeUpdate> {
        ACTIVATION_REQUESTED.store(true, Ordering::SeqCst);
        event_hub().broadcast(initial_tree_event_json());
        None
    }
}

struct QueuedActionHandler;

impl ActionHandler for QueuedActionHandler {
    fn do_action(&mut self, request: ActionRequest) {
        let mut value = match serde_json::to_value(&request) {
            Ok(v) => v,
            Err(_) => return,
        };
        if let Some(obj) = value.as_object_mut() {
            obj.insert("type".into(), json!("action"));
        }
        event_hub().broadcast(value.to_string());
    }
}

#[cfg(target_os = "windows")]
thread_local! {
    /// The subclassing adapter is window-loop-thread affine. Updates are
    /// marshalled through LoopCmd rather than letting JS touch this object.
    static PLATFORM_ADAPTER: RefCell<Option<accesskit_windows::SubclassingAdapter>> =
        const { RefCell::new(None) };
}

#[cfg(target_os = "macos")]
thread_local! {
    /// AppKit objects are main-thread affine. On macOS the JS thread is also
    /// the winit/main thread in this runtime, so direct application is correct.
    static PLATFORM_ADAPTER: RefCell<Option<accesskit_macos::SubclassingAdapter>> =
        const { RefCell::new(None) };
}

/// External opt-out mirrored by the JS loader. The adapter is otherwise
/// installed even before html-ui starts because correct subclassing is only
/// possible before first show; inactive AccessKit adapters are cheap.
pub(crate) fn platform_enabled() -> bool {
    std::env::var("DOWNDRAFT_NO_ACCESSIBILITY").ok().as_deref() != Some("1")
}

/// Install the platform adapter immediately after window creation and before
/// the first show. This is called on the window/event-loop thread.
pub(crate) fn install(window: &dyn winit::window::Window) {
    let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        install_inner(window);
    }));
}

fn install_inner(window: &dyn winit::window::Window) {
    use winit::raw_window_handle::{HasWindowHandle, RawWindowHandle};

    if !platform_enabled() {
        return;
    }

    // Replacing the adapter first makes window destroy/recreate idempotent
    // even if teardown ordering left an old subclass behind.
    PLATFORM_ADAPTER.with(|slot| {
        drop(slot.borrow_mut().take());
    });

    let Ok(handle) = window.window_handle() else {
        return;
    };

    #[cfg(target_os = "windows")]
    {
        let RawWindowHandle::Win32(raw) = handle.as_raw() else {
            return;
        };
        let adapter = accesskit_windows::SubclassingAdapter::new(
            accesskit_windows::HWND(raw.hwnd.get() as *mut _),
            QueuedActivationHandler,
            QueuedActionHandler,
        );
        PLATFORM_ADAPTER.with(|slot| {
            *slot.borrow_mut() = Some(adapter);
        });
        ADAPTER_INSTALLED.store(true, Ordering::SeqCst);
    }

    #[cfg(target_os = "macos")]
    {
        let RawWindowHandle::AppKit(raw) = handle.as_raw() else {
            return;
        };
        let adapter = unsafe {
            accesskit_macos::SubclassingAdapter::new(
                raw.ns_view.as_ptr(),
                QueuedActivationHandler,
                QueuedActionHandler,
            )
        };
        PLATFORM_ADAPTER.with(|slot| {
            *slot.borrow_mut() = Some(adapter);
        });
        ADAPTER_INSTALLED.store(true, Ordering::SeqCst);
    }
}

/// Apply an update on the thread that owns the platform adapter. Windows
/// reaches this through LoopCmd; macOS calls it directly from the main thread.
pub(crate) fn apply_update(update: TreeUpdate) {
    let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        PLATFORM_ADAPTER.with(|slot| {
            let mut guard = slot.borrow_mut();
            let Some(adapter) = guard.as_mut() else {
                return;
            };
            if let Some(events) = adapter.update_if_active(|| update) {
                events.raise();
            }
        });
    }));
}

#[cfg(target_os = "macos")]
fn apply_focus(focused: bool) {
    let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        PLATFORM_ADAPTER.with(|slot| {
            let mut guard = slot.borrow_mut();
            let Some(adapter) = guard.as_mut() else {
                return;
            };
            if let Some(events) = adapter.update_view_focus_state(focused) {
                events.raise();
            }
        });
    }));
}

/// macOS needs winit focus events forwarded; Windows subclassing observes
/// WM_SETFOCUS/WM_KILLFOCUS itself.
#[cfg(target_os = "macos")]
pub(crate) fn process_window_event(ev: &winit::event::WindowEvent) {
    if let winit::event::WindowEvent::Focused(focused) = ev {
        apply_focus(*focused);
    }
}

/// Drop the adapter on its owning thread. Called from LoopCmd on Windows.
#[cfg(target_os = "windows")]
pub(crate) fn drop_adapter_local() {
    PLATFORM_ADAPTER.with(|slot| {
        drop(slot.borrow_mut().take());
    });
    ADAPTER_INSTALLED.store(false, Ordering::SeqCst);
}

/// Request adapter teardown from any thread. Dropping the subclass adapter is
/// a window-thread operation on Windows; macOS is already main-thread affine.
pub(crate) fn request_drop_adapter() {
    #[cfg(target_os = "windows")]
    {
        let _ = super::post_loop_cmd(super::LoopCmd::A11yDestroy);
    }
    #[cfg(target_os = "macos")]
    {
        PLATFORM_ADAPTER.with(|slot| {
            drop(slot.borrow_mut().take());
        });
        ADAPTER_INSTALLED.store(false, Ordering::SeqCst);
    }
}

/// FFI client state. Unlike the Linux companion cdylib, this is deliberately
/// not the platform adapter itself: the adapter is installed automatically at
/// window birth and lives on the window thread. The client is a thread-safe
/// queue reader plus output buffer.
pub struct A11yClient {
    queue: Arc<EventQueue>,
    out_buf: Vec<u8>,
}

/// Create a client for the primary window's platform accessibility adapter.
#[no_mangle]
pub extern "C" fn dd_accessibility_create() -> *mut A11yClient {
    ffi(std::ptr::null_mut(), || {
        let queue = event_hub().register();
        if ACTIVATION_REQUESTED.load(Ordering::SeqCst) {
            queue.push(initial_tree_event_json());
        }
        Box::into_raw(Box::new(A11yClient {
            queue,
            out_buf: Vec::new(),
        }))
    })
}

/// 1 when the UIA/NSAccessibility adapter was successfully installed for the
/// current primary window. Assistive-technology activation is still lazy and
/// is reported through queued events.
#[no_mangle]
pub extern "C" fn dd_accessibility_backend_available() -> c_int {
    ADAPTER_INSTALLED.load(Ordering::SeqCst) as c_int
}

/// Apply one serialized accesskit::TreeUpdate. Input is parsed and validated
/// synchronously; Windows application is marshalled to the window thread.
///
/// # Safety
/// `handle` must be a live client from dd_accessibility_create; `json_ptr`
/// must point to `json_len` readable bytes.
#[no_mangle]
pub unsafe extern "C" fn dd_accessibility_update(
    handle: *mut A11yClient,
    json_ptr: *const u8,
    json_len: usize,
) -> c_int {
    ffi(ERR_INTERNAL, || {
        if handle.is_null() {
            return ERR_ARGS;
        }
        let Some(bytes) = (unsafe { read_bytes(json_ptr, json_len) }) else {
            return ERR_ARGS;
        };
        let update: TreeUpdate = match serde_json::from_slice(bytes) {
            Ok(u) => u,
            Err(_) => return ERR_PARSE,
        };
        #[cfg(target_os = "windows")]
        {
            let _ = super::post_loop_cmd(super::LoopCmd::A11yUpdate(update));
        }
        #[cfg(target_os = "macos")]
        {
            apply_update(update);
        }
        0
    })
}

/// Drain queued adapter events as a JSON array into the client-owned output
/// buffer. Null means no events. The pointer is valid until the next poll on
/// the same client.
///
/// # Safety
/// `handle` must be a live client from dd_accessibility_create.
#[no_mangle]
pub extern "C" fn dd_accessibility_poll_events(handle: *mut A11yClient) -> *const u8 {
    ffi(std::ptr::null(), || {
        if handle.is_null() {
            return std::ptr::null();
        }
        let a = unsafe { &mut *handle };
        let Some(bytes) = a.queue.drain_json() else {
            a.out_buf.clear();
            return std::ptr::null();
        };
        a.out_buf.clear();
        a.out_buf.extend_from_slice(&bytes);
        a.out_buf.as_ptr()
    })
}

/// Byte length of the last dd_accessibility_poll_events buffer.
#[no_mangle]
pub extern "C" fn dd_accessibility_events_len(handle: *mut A11yClient) -> usize {
    ffi(0, || {
        if handle.is_null() {
            return 0;
        }
        unsafe { &*handle }.out_buf.len()
    })
}

/// Update host focus. Windows subclassing already observes WM focus messages;
/// macOS applies the same state explicitly because JS also receives focus via
/// the cross-platform bridge rather than winit internals.
#[no_mangle]
pub extern "C" fn dd_accessibility_set_window_focus(handle: *mut A11yClient, focused: c_int) {
    ffi((), || {
        if handle.is_null() {
            return;
        }
        #[cfg(target_os = "macos")]
        apply_focus(focused != 0);
        #[cfg(target_os = "windows")]
        let _ = focused;
    })
}

/// Bounds conversion is handled by the UIA/NSAccessibility adapters through
/// the native window/view. The uniform ABI keeps the arguments so callers do
/// not need per-backend behavior.
#[no_mangle]
pub extern "C" fn dd_accessibility_set_window_bounds(
    _handle: *mut A11yClient,
    _outer_x0: f64,
    _outer_y0: f64,
    _outer_x1: f64,
    _outer_y1: f64,
    _inner_x0: f64,
    _inner_y0: f64,
    _inner_x1: f64,
    _inner_y1: f64,
) {
}

/// Destroy one client. The platform adapter itself is window-lived, not
/// client-lived: unlike AT-SPI it cannot be uninstalled and reinstalled after
/// the window has been shown, so it remains available to a later html-ui/host
/// generation and is torn down with the window. `handle` must not be used
/// after this call.
///
/// # Safety
/// `handle` must be a live client pointer, or null (no-op).
#[no_mangle]
pub extern "C" fn dd_accessibility_destroy(handle: *mut A11yClient) {
    ffi((), || {
        if !handle.is_null() {
            drop(unsafe { Box::from_raw(handle) });
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn activation_broadcasts_and_replays_for_reconnected_clients() {
        let first = event_hub().register();
        QueuedActivationHandler.request_initial_tree();
        let first_events = String::from_utf8(first.drain_json().unwrap()).unwrap();
        assert!(first_events.contains("initialTreeRequested"));

        // A later client represents an html-ui/host generation reconnecting
        // to the same window-lived platform adapter. It must learn that the
        // adapter is active even though the original callback was one-shot.
        let second = event_hub().register();
        let replayed = String::from_utf8(second.drain_json().unwrap()).unwrap();
        assert!(replayed.contains("initialTreeRequested"));

        event_hub().broadcast("{\"type\":\"action\"}".into());
        assert!(second.drain_json().is_some());
        drop(first);
        event_hub().broadcast("{\"type\":\"action\"}".into());
        assert!(second.drain_json().is_some());
    }
}
