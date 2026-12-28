//! libdowndraft_android — Android NativeActivity entry point.
//!
//! On Android this cdylib IS the process: it statically links
//! downdraft-platform (rlib), so every dd_window_*/wgpu_shim_* export lives in
//! this one .so. The JS side dlopens *this* library for FFI — that keeps a
//! single copy of the platform statics (the winit event state in particular
//! MUST be the same instance the JS thread drains).
//!
//! Boot order:
//!   ANativeActivity_onCreate (android-activity) → android_main()
//!     1. redirect stdout/stderr → logcat (all println!/JS console output)
//!     2. spawn JS thread → extract APK asset bundle → node::Start()
//!     3. downdraft_platform_run_android_app(app) — winit loop, never returns

#![cfg(target_os = "android")]
#![deny(clippy::print_stdout, clippy::print_stderr)]
use std::ffi::{c_char, c_int, c_void, CStr, CString};
use std::io::Write;
use std::os::unix::ffi::OsStrExt;
use std::path::{Path, PathBuf};

use android_activity::AndroidApp;
use ndk::asset::AssetManager;

// Force the statically linked platform object's ABI exports into this
// cdylib — JS dlopens libdowndraft_android.so as the platform library.
#[used]
static RETAIN_PLATFORM_ABI_EXPORT: extern "C" fn() -> u32 = downdraft_platform::dd_abi_version;
#[used]
static RETAIN_PLATFORM_LOG_EXPORT: unsafe extern "C" fn(*mut u8, usize) -> usize =
    downdraft_platform::dd_native_log_next;

// node::Start is C++ ABI — resolved by its Itanium-mangled symbol.
// Signature: int node::Start(int argc, char** argv).
const NODE_START_SYM: &CStr = c"_ZN4node5StartEiPPc";
type NodeStart = unsafe extern "C" fn(c_int, *const *const c_char) -> c_int;

extern "C" {
    fn __android_log_write(prio: c_int, tag: *const c_char, text: *const c_char) -> c_int;
}

const LOG_INFO: c_int = 4;
const LOG_ERROR: c_int = 6;
const TAG: &CStr = c"downdraft";

fn log(prio: c_int, msg: &str) {
    let Ok(msg) = CString::new(msg) else { return };
    unsafe { __android_log_write(prio, TAG.as_ptr(), msg.as_ptr()) };
}

/// Asset subtree inside the APK → extracted to internalDataPath/bundle/.
/// The file node::Start runs is bundle/index.js — the packaging contract
/// owned by scripts/package-mobile.mjs.
const BUNDLE_ASSET_DIR: &str = "bundle";
const BUNDLE_ENTRY: &str = "index.js";

#[no_mangle]
fn android_main(app: AndroidApp) {
    redirect_stdio_to_logcat();
    log(LOG_INFO, "android_main: booting");

    // Publish the JavaVM + activity Context so native code can reach Java —
    // the WPE WebUI backend calls WKRuntime.initialize(Context) through it.
    // vm_as_ptr: *mut JavaVM; activity_as_ptr: Activity jobject (global ref).
    // Guarded: winit may already have registered the context for the event
    // loop — initialize_android_context asserts on re-init.
    if ndk_context::android_context().vm().is_null() {
        unsafe {
            ndk_context::initialize_android_context(
                app.vm_as_ptr().cast(),
                app.activity_as_ptr().cast(),
            );
        }
    }
    // ndk-context's ANDROID_CONTEXT is a per-cdylib static — engine
    // cdylibs loaded later (libdowndraft_webui_wpe) hold their own copy
    // and can't see the registration above. Publish the raw JavaVM +
    // Context pointers through env so any cdylib can reach Java.
    let actx = ndk_context::android_context();
    let vm_hex = CString::new(format!("{:x}", actx.vm() as usize)).unwrap();
    let obj_hex = CString::new(format!("{:x}", actx.context() as usize)).unwrap();
    unsafe {
        libc::setenv(c"DD_ANDROID_JVM_PTR".as_ptr(), vm_hex.as_ptr(), 1);
        libc::setenv(c"DD_ANDROID_CONTEXT_PTR".as_ptr(), obj_hex.as_ptr(), 1);
    }

    let js_app = app.clone();
    // JS + V8 interpreter frames + FFI call chains need a real stack —
    // Rust's 2 MiB thread default (bionic's own is 1 MiB) is far too thin;
    // Node's main thread on desktop gets ~8 MiB of system stack. Give the
    // engine thread headroom comparable to a desktop main thread.
    std::thread::Builder::new()
        .stack_size(32 * 1024 * 1024)
        .spawn(move || js_thread(js_app))
        .expect("spawn js thread");

    // winit owns the app thread from here on.
    downdraft_platform::downdraft_platform_run_android_app(app);
}

/// Bridge Rust/JS stdio into logcat: dup2 a pipe onto fds 1+2 and forward each
/// line. Covers println!/eprintln!, Node's own stdout/stderr writes, and any
/// FFI-side fprintf we don't control.
fn redirect_stdio_to_logcat() {
    unsafe {
        let mut fds = [0i32; 2];
        if libc::pipe(fds.as_mut_ptr()) != 0 {
            return;
        }
        libc::dup2(fds[1], libc::STDOUT_FILENO);
        libc::dup2(fds[1], libc::STDERR_FILENO);
        libc::close(fds[1]);
        let rfd = fds[0];
        std::thread::spawn(move || {
            let mut buf = [0u8; 4096];
            let mut line = Vec::with_capacity(256);
            loop {
                let n = libc::read(rfd, buf.as_mut_ptr().cast::<c_void>(), buf.len());
                if n <= 0 {
                    break;
                }
                for &b in &buf[..n as usize] {
                    if b == b'\n' {
                        write_line(&line);
                        line.clear();
                    } else {
                        line.push(b);
                    }
                }
            }
            if !line.is_empty() {
                write_line(&line);
            }
        });
    }
}

fn write_line(line: &[u8]) {
    let Ok(text) = CString::new(line) else { return };
    unsafe { __android_log_write(LOG_INFO, TAG.as_ptr(), text.as_ptr()) };
}

fn log_native_stack_probe(phase: &str) {
    unsafe {
        let local = 0u8;
        let mut attr: libc::pthread_attr_t = std::mem::zeroed();
        if libc::pthread_getattr_np(libc::pthread_self(), &mut attr) != 0 {
            log(
                LOG_ERROR,
                &format!("stack probe {phase}: pthread_getattr_np failed"),
            );
            return;
        }
        let mut base: *mut c_void = std::ptr::null_mut();
        let mut size = 0usize;
        let mut guard = 0usize;
        libc::pthread_attr_getstack(&mut attr, &mut base, &mut size);
        libc::pthread_attr_getguardsize(&mut attr, &mut guard);
        libc::pthread_attr_destroy(&mut attr);
        log(
            LOG_INFO,
            &format!(
                "stack probe {phase}: local={:p} base={base:p} size={size:#x} end={:#x} guard={guard:#x}",
                &local,
                base as usize + size,
            ),
        );
    }
}

/// JS thread: extract the bundled engine+app assets, then hand control to
/// libnode for the process lifetime.
fn js_thread(app: AndroidApp) {
    log_native_stack_probe("pre-attach");
    let vm = unsafe { jni::JavaVM::from_raw(app.vm_as_ptr().cast()) };
    match vm.attach_current_thread(|_env| -> jni::errors::Result<()> { Ok(()) }) {
        Ok(_) => log(LOG_INFO, "jni attach node thread: ok"),
        Err(e) => log(LOG_ERROR, &format!("jni attach node thread failed: {e:?}")),
    }
    log_native_stack_probe("post-attach");

    let root = match prepare_bundle(&app) {
        Ok(p) => p,
        Err(e) => {
            log(LOG_ERROR, &format!("bundle extraction failed: {e}"));
            return;
        }
    };
    let entry = root.join(BUNDLE_ENTRY);
    log(LOG_INFO, &format!("node_start → {}", entry.display()));

    // Process env for the JS side: HOME/TMPDIR keep node + the engine's
    // save/path code pointed at writable storage; DOWNDRAFT_BUNDLE_DIR is
    // the extraction root the packaged bundle resolves paths against
    // (import.meta.dir rewrites, worker files, dd-assets).
    let data = app.internal_data_path().unwrap_or_else(|| root.clone());
    let _ = std::fs::create_dir_all(data.join("tmp"));
    set_env(c"HOME", &data);
    set_env(c"TMPDIR", &data.join("tmp"));
    set_env(c"DOWNDRAFT_DATA_DIR", &data);
    set_env(c"DOWNDRAFT_BUNDLE_DIR", &root);

    // Full-flavor node-mobile builds are small-icu and intentionally exclude
    // break-iterator resources. Without external ICU data, constructing or
    // using Intl.Segmenter can dereference V8's null BreakIterator and kill
    // the process. package-mobile stages the matching icudt*l.dat under
    // bundle/icu/; point NODE_ICU_DATA at it before node::Start. This is only
    // a default — dd-env.txt can still override it below.
    let icu_dir = root.join("icu");
    if std::env::var_os("NODE_ICU_DATA").is_none() && has_icu_data(&icu_dir) {
        set_env(c"NODE_ICU_DATA", &icu_dir);
        log(LOG_INFO, &format!("NODE_ICU_DATA → {}", icu_dir.display()));
    }

    // Packager-injected env (dd-env.txt — "KEY=VALUE" lines, e.g. the
    // bench's DD_BENCH_TEST/DD_BENCH_SCREENSHOT probes). The external
    // files dir is also consulted (adb-pushable without repackaging);
    // entries there win over the bundle copy.
    for env_file in [
        root.join("dd-env.txt"),
        app.external_data_path()
            .map(|p| p.join("dd-env.txt"))
            .unwrap_or_default(),
    ] {
        if let Ok(body) = std::fs::read_to_string(&env_file) {
            for line in body.lines() {
                let Some((k, v)) = line.split_once('=') else {
                    continue;
                };
                if let (Ok(k), Ok(v)) = (CString::new(k), CString::new(v)) {
                    unsafe { libc::setenv(k.as_ptr(), v.as_ptr(), 1) };
                }
            }
        }
    }

    // DD_LIB_PRELOAD=<soname>[:<soname>…] — dlopen each lib
    // RTLD_NOW|RTLD_GLOBAL before libnode loads. Debug hook for
    // controlling native symbol load order (e.g. the WPE runtime set vs.
    // libc++_shared interposition experiments).
    if let Ok(list) = std::env::var("DD_LIB_PRELOAD") {
        for name in list.split(':').filter(|s| !s.is_empty()) {
            let Ok(c) = CString::new(name) else { continue };
            let h = unsafe { libc::dlopen(c.as_ptr(), libc::RTLD_NOW | libc::RTLD_GLOBAL) };
            if h.is_null() {
                let e = unsafe { libc::dlerror() };
                let msg = if e.is_null() {
                    "unknown".to_string()
                } else {
                    unsafe { CStr::from_ptr(e) }.to_string_lossy().into_owned()
                };
                log(LOG_ERROR, &format!("preload {name}: {msg}"));
            } else {
                log(LOG_INFO, &format!("preload {name}: ok"));
            }
        }
    }

    // Native addons (.node) resolve napi_* symbols from the namespace's
    // reloc-time global group — they carry no DT_NEEDED libnode.so. On
    // bionic that group consists ONLY of libraries whose own DT_FLAGS_1
    // carries DF_1_GLOBAL (RTLD_GLOBAL request flags do NOT enter it);
    // our libnode.so is linked -Wl,-z,global for exactly this reason.
    // We still dlopen it ourselves rather than DT_NEEDED so the first
    // load happens under our control before node::Start runs.
    let node_start = match load_node(&app) {
        Some(f) => f,
        None => {
            log(LOG_ERROR, "libnode.so not loadable — aborting node start");
            return;
        }
    };

    let argv0 = CString::new("node").unwrap();
    let argv1 = CString::new(entry.as_os_str().as_bytes()).unwrap();
    let argv = [argv0.as_ptr(), argv1.as_ptr()];

    let rc = unsafe { node_start(2, argv.as_ptr()) };
    log(LOG_ERROR, &format!("node_start exited rc={rc}"));
}

/// First-load libnode.so RTLD_GLOBAL and resolve node::Start via dlsym.
/// Bare soname first (the classloader namespace searches the app lib dir);
/// falls back to an absolute path derived from our own .so via dladdr
/// (bionic has no dlinfo).
fn load_node(app: &AndroidApp) -> Option<NodeStart> {
    let _ = app;
    unsafe {
        let mut h = libc::dlopen(c"libnode.so".as_ptr(), libc::RTLD_NOW | libc::RTLD_GLOBAL);
        if h.is_null() {
            // Derive <our lib dir>/libnode.so from this .so's mapped path.
            let mut info: libc::Dl_info = std::mem::zeroed();
            if libc::dladdr(load_node as usize as *const c_void, &mut info) != 0
                && !info.dli_fname.is_null()
            {
                let self_path = CStr::from_ptr(info.dli_fname).to_string_lossy();
                if let Some(dir) = Path::new(self_path.as_ref()).parent() {
                    let p = CString::new(dir.join("libnode.so").as_os_str().as_bytes()).ok()?;
                    h = libc::dlopen(p.as_ptr(), libc::RTLD_NOW | libc::RTLD_GLOBAL);
                }
            }
        }
        if h.is_null() {
            let e = libc::dlerror();
            let msg = if e.is_null() {
                "unknown".into()
            } else {
                CStr::from_ptr(e).to_string_lossy().into_owned()
            };
            log(LOG_ERROR, &format!("dlopen libnode.so: {msg}"));
            return None;
        }
        let sym = libc::dlsym(h, NODE_START_SYM.as_ptr());
        if sym.is_null() {
            log(LOG_ERROR, "dlsym node::Start failed");
            return None;
        }
        // Probe: RTLD_DEFAULT searches the global group — the same scope
        // .node addons resolve their undefined napi_* symbols against.
        let probe = libc::dlsym(libc::RTLD_DEFAULT, c"napi_delete_reference".as_ptr());
        log(
            LOG_INFO,
            &format!(
                "napi probe via RTLD_DEFAULT: {}",
                if probe.is_null() { "MISSING" } else { "ok" }
            ),
        );
        Some(std::mem::transmute::<*mut c_void, NodeStart>(sym))
    }
}

fn set_env(key: &'static CStr, value: &Path) {
    let Ok(val) = CString::new(value.as_os_str().as_bytes()) else {
        return;
    };
    unsafe { libc::setenv(key.as_ptr(), val.as_ptr(), 1) };
}

fn has_icu_data(dir: &Path) -> bool {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return false;
    };
    entries.flatten().any(|entry| {
        let name = entry.file_name();
        let name = name.to_string_lossy();
        name.starts_with("icudt") && name.ends_with("l.dat")
    })
}

/// Mirror assets/<BUNDLE_ASSET_DIR>/ into internalDataPath/<BUNDLE_ASSET_DIR>/.
/// Always copies — bundles are small and this doubles as the
/// "fresh install on every deploy" semantic APK updates need anyway.
fn prepare_bundle(app: &AndroidApp) -> std::io::Result<PathBuf> {
    let mgr = app.asset_manager();
    let dest_root = app
        .internal_data_path()
        .ok_or_else(|| std::io::Error::other("internal_data_path unavailable"))?
        .join(BUNDLE_ASSET_DIR);
    // Wipe first — extraction mirrors the manifest but never prunes, so
    // removed files (e.g. a previous build's dd-env.txt) would linger and
    // leak env vars / stale modules across reinstalls.
    if dest_root.exists() {
        std::fs::remove_dir_all(&dest_root)?;
    }
    extract_dir(&mgr, &dest_root)?;
    Ok(dest_root)
}

/// AAssetDir does NOT enumerate subdirectories (only direct child file
/// names), so a nested bundle can't be discovered by walking. The packager
/// writes bundle/manifest.txt listing every bundled file — extraction just
/// follows the list.
fn extract_dir(mgr: &AssetManager, dest: &Path) -> std::io::Result<()> {
    std::fs::create_dir_all(dest)?;

    let manifest_rel = format!("{BUNDLE_ASSET_DIR}/manifest.txt");
    let manifest = read_asset(mgr, &manifest_rel)?;
    for line in manifest.split(|&b| b == b'\n') {
        if line.is_empty() || line == b"manifest.txt" {
            continue;
        }
        // Lines are "asset_path\tdest_path" — aapt2 drops dot-prefixed
        // path segments, so the packager stages those files under sanitized
        // names while dest_path stays verbatim. Pre-mapping manifests (no
        // tab) still work: asset == dest.
        let text = String::from_utf8_lossy(line);
        let (asset_rel, dest_rel) = text.split_once('\t').unwrap_or((&text, &text));
        let src = format!("{BUNDLE_ASSET_DIR}/{asset_rel}");
        let bytes = read_asset(mgr, &src)?;
        let out_path = dest.join(dest_rel);
        if let Some(parent) = out_path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        std::fs::File::create(&out_path)?.write_all(&bytes)?;
    }
    Ok(())
}

fn read_asset(mgr: &AssetManager, rel: &str) -> std::io::Result<Vec<u8>> {
    let c =
        CString::new(rel).map_err(|_| std::io::Error::other(format!("nul in asset path {rel}")))?;
    let mut asset = mgr
        .open(&c)
        .ok_or_else(|| std::io::Error::other(format!("asset {rel} missing")))?;
    Ok(asset.buffer()?.to_vec())
}

// ── NativeInputConnection JNI bridge ─────────────────────────────────────
// These symbols are resolved by android.view.inputmethod through the class
// loader that loaded libdowndraft_android.so. They live in the shell crate
// (not merely in a dlopen'd dependency) precisely so Android's JNI native
// method lookup can find them. Events are pushed into the platform queue and
// therefore surface to JS exactly like hardware keyboard input.

#[no_mangle]
pub unsafe extern "C" fn Java_com_downdraft_shell_NativeInputConnection_nativeCommitText(
    env: *mut jni::sys::JNIEnv,
    _obj: jni::sys::jobject,
    text: jni::sys::jstring,
) {
    if env.is_null() || text.is_null() {
        return;
    }
    unsafe {
        let len = ((**env).v1_1.GetStringLength)(env, text);
        let chars = ((**env).v1_1.GetStringChars)(env, text, std::ptr::null_mut());
        if chars.is_null() || len <= 0 {
            return;
        }
        let units = std::slice::from_raw_parts(chars as *const u16, len as usize);
        let value = String::from_utf16_lossy(units);
        ((**env).v1_1.ReleaseStringChars)(env, text, chars);
        downdraft_platform::inject_ime_text(value);
    }
}

#[no_mangle]
pub unsafe extern "C" fn Java_com_downdraft_shell_NativeInputConnection_nativeKeyEvent(
    _env: *mut jni::sys::JNIEnv,
    _obj: jni::sys::jobject,
    keycode: jni::sys::jint,
    unicode: jni::sys::jint,
    down: jni::sys::jboolean,
) {
    let is_down = down;
    downdraft_platform::inject_ime_key(keycode, unicode, is_down);
    // Hardware keyboards receive keydown + textinput as separate wire events.
    // Mirror that shape for IME-injected printable key events; editor code
    // treats keydown as command/navigation and textinput as insertion.
    if is_down && unicode >= 32 && unicode != 127 {
        if let Some(ch) = char::from_u32(unicode as u32) {
            downdraft_platform::inject_ime_text(ch.to_string());
        }
    }
}
