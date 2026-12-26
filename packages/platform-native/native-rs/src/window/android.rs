//! Android entry: owns the winit loop on the app thread and feeds the shared
//! event queue (events.rs) the JS thread drains via poll/wait_event.
//!
//! Lifecycle: `run_app` → `EventLoop::run_app(AndroidPump)` on this thread
//! (it never returns). `resumed` creates the deferred window once
//! `dd_window_create` has recorded a request; `suspended` drops it so
//! wgpu surfaces invalidate; touch/keyboard events translate through the same
//! code desktop uses.
//!
//! Ordering: Android fires `resumed` as soon as the surface exists — usually
//! long before Node/JS has booted and called dd_window_create. So the
//! JS-side request wakes the loop via an EventLoopProxy (user_event) — the
//! window is created by whichever arrives second: resumed() or the request.

use std::ffi::c_int;
use std::ffi::c_void;
use std::os::raw::c_char;
use std::sync::atomic::{AtomicBool, AtomicPtr, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use winit::dpi::LogicalSize;
use winit::event::{DeviceEvent, WindowEvent};
use winit::event_loop::{ActiveEventLoop, ControlFlow, EventLoop, EventLoopProxy};
use winit::platform::android::activity::AndroidApp;
use winit::platform::android::EventLoopBuilderExtAndroid;
use winit::window::WindowAttributes;

use super::events::{self, Ev};
use super::{cstr_title, install_window, CTX};

/// Last window request recorded by dd_window_create (JS thread). Kept
/// (not consumed) so resume-after-suspend can recreate the window — JS never
/// re-issues the request.
static REQ: Mutex<Option<(String, u32, u32)>> = Mutex::new(None);

/// The AndroidApp handle — stashed so resumed() can publish the activity's
/// ANativeWindow to sibling cdylibs (the WPE webui backend parents its
/// SurfaceControl layer from it) through DD_ANDROID_WINDOW_PTR, the same env
/// channel android-shell uses for DD_ANDROID_JVM_PTR.
static APP: Mutex<Option<AndroidApp>> = Mutex::new(None);

extern "C" {
    fn ANativeWindow_acquire(window: *mut c_void);
}

/// Return the activity's ANativeWindow with a caller-owned reference —
/// resolved via dlsym(RTLD_DEFAULT) by sibling cdylibs (the WPE webui
/// backend parents its SurfaceControl layer from it). The acquire happens
/// while android-activity's NativeWindow clone guard is alive, so the
/// returned pointer can never dangle the way an env-published raw pointer
/// could across surface recreate. Null before the first resumed() and after
/// the surface dies — callers fall back to a headless path.
#[no_mangle]
pub extern "C" fn dd_android_activity_window() -> *mut c_void {
    let g = APP.lock().unwrap();
    let win = g.as_ref().and_then(|a| a.native_window());
    match win {
        Some(w) => {
            let p = w.ptr().as_ptr() as *mut c_void;
            unsafe { ANativeWindow_acquire(p) };
            p
        }
        None => std::ptr::null_mut(),
    }
}

/// Invoke com.downdraft.shell.NativeShell's static IME helpers. The class
/// lives in the APK's small dex payload and is loaded through the activity
/// class loader (JNI FindClass from an attached native thread does not use
/// the application loader reliably on Android).
fn call_native_shell_ime(app: &AndroidApp, method: &'static str) -> bool {
    use jni::sys::{jmethodID, jobject, JNIEnv};
    use std::ffi::CString;

    unsafe fn mid(env: *mut JNIEnv, obj: jobject, name: &str, sig: &str) -> Option<jmethodID> {
        if obj.is_null() {
            return None;
        }
        let class = unsafe { ((**env).v1_1.GetObjectClass)(env, obj) };
        if class.is_null() {
            return None;
        }
        let n = CString::new(name).ok()?;
        let s = CString::new(sig).ok()?;
        let id = unsafe { ((**env).v1_1.GetMethodID)(env, class, n.as_ptr(), s.as_ptr()) };
        unsafe { ((**env).v1_1.DeleteLocalRef)(env, class) };
        if id.is_null() {
            None
        } else {
            Some(id)
        }
    }

    let jvm = unsafe { jni::JavaVM::from_raw(app.vm_as_ptr().cast()) };
    jvm.attach_current_thread(|env| -> jni::errors::Result<bool> {
        let raw = env.get_raw();
        let activity = app.activity_as_ptr() as jobject;
        let result = unsafe {
            let loader_mid = mid(raw, activity, "getClassLoader", "()Ljava/lang/ClassLoader;");
            let loader = loader_mid.map_or(std::ptr::null_mut(), |m| {
                ((**raw).v1_1.CallObjectMethod)(raw, activity, m)
            });
            let load_mid = mid(
                raw,
                loader,
                "loadClass",
                "(Ljava/lang/String;)Ljava/lang/Class;",
            );
            let class = load_mid.map_or(std::ptr::null_mut(), |m| {
                let name =
                    ((**raw).v1_1.NewStringUTF)(raw, c"com.downdraft.shell.NativeShell".as_ptr());
                ((**raw).v1_1.CallObjectMethod)(raw, loader, m, name)
            });
            if class.is_null() {
                false
            } else {
                let name = CString::new(method).unwrap();
                let sig = c"(Landroid/app/Activity;)Z";
                let m = ((**raw).v1_1.GetStaticMethodID)(raw, class, name.as_ptr(), sig.as_ptr());
                !m.is_null() && ((**raw).v1_1.CallStaticBooleanMethod)(raw, class, m, activity)
            }
        };
        if env.exception_check() {
            env.exception_clear();
            return Ok(false);
        }
        Ok(result)
    })
    .unwrap_or(false)
}

/// Show the keyboard through the dex'd shell view. NativeActivity's own
/// content view is neither focusable nor an editor on current Android, and
/// android-activity's helper passes the DecorView to showSoftInput, which is
/// rejected at PHASE_CLIENT_VIEW_SERVED. Posting preserves ordering without
/// blocking the JS thread on the UI thread.
pub(crate) fn show_soft_input() {
    let app = APP.lock().unwrap().clone();
    if let Some(app) = app {
        app.clone().run_on_java_main_thread(Box::new(move || {
            if !call_native_shell_ime(&app, "focusAndShow") {
                downdraft_native_log::dd_log!(
                    warn,
                    "window",
                    "NativeShell.focusAndShow rejected or unavailable"
                );
            }
        }));
    }
}

pub(crate) fn hide_soft_input() {
    let app = APP.lock().unwrap().clone();
    if let Some(app) = app {
        app.clone().run_on_java_main_thread(Box::new(move || {
            if !call_native_shell_ime(&app, "hide") {
                app.hide_soft_input(false);
            }
        }));
    }
}

/// Proxy to wake the loop from the JS thread when a create request arrives
/// while already resumed (the common case — Node boots after first resume).
static PROXY: Mutex<Option<EventLoopProxy>> = Mutex::new(None);

/// wgpu surfaces released by the JS thread (wgpu_shim_release_surface). The
/// real drop is marshaled onto the app thread: vkDestroySurfaceKHR destroys
/// the ANativeWindow's BLASTBufferQueue, whose TransactionHangCallback deleter
/// attaches the calling thread to the JVM — AttachCurrentThread aborts in
/// art::Thread::InitStackHwm on Rust-spawned threads, but this thread is
/// already attached.
static PENDING_RELEASES: Mutex<Vec<usize>> = Mutex::new(Vec::new());

pub(crate) fn defer_surface_release(p: usize) {
    PENDING_RELEASES.lock().unwrap().push(p);
    if let Some(proxy) = PROXY.lock().unwrap().as_ref() {
        proxy.wake_up();
    }
}

fn drain_surface_releases() {
    let mut pending = PENDING_RELEASES.lock().unwrap();
    for p in pending.drain(..) {
        crate::gpu::release_surface_sync(p as *mut c_void);
    }
}

struct AndroidPump {
    /// True between resumed() and suspended(). Window creation is only legal
    /// while resumed — a pending request waits otherwise.
    resumed: bool,
}

impl AndroidPump {
    fn try_create_window(&mut self, el: &dyn ActiveEventLoop) {
        if !self.resumed {
            return;
        }
        if CTX
            .lock()
            .unwrap()
            .as_ref()
            .is_some_and(|x| x.window.is_some())
        {
            return;
        }
        let req = REQ.lock().unwrap().clone();
        let Some((title, w, h)) = req else { return };
        let attrs = WindowAttributes::default()
            .with_title(title)
            .with_surface_size(LogicalSize::new(w.max(1) as f64, h.max(1) as f64))
            .with_resizable(true)
            .with_visible(true);
        match el.create_window(attrs) {
            Ok(win) => {
                // Android delivers WindowResized when the surface changes,
                // but that usually happens during the first resumed() — long
                // before Node has booted far enough to request the window.
                // create_window itself does not synthesize the event, so
                // without this seed the JS surface can remain at the advisory
                // 1200×800 request while the real backing window is 2400×1600.
                // Besides blurry upscaling, pointer physical coordinates are
                // then doubly offset from every hit-test rect.
                let size = win.surface_size();
                let native_size = APP
                    .lock()
                    .unwrap()
                    .as_ref()
                    .and_then(|app| app.native_window())
                    .map(|w| (w.width(), w.height()));
                let (width, height) = match native_size {
                    Some((w, h)) if w > 0 && h > 0 => (w, h),
                    _ => (size.width as i32, size.height as i32),
                };
                install_window(Arc::from(win));
                if width > 0 && height > 0 {
                    events::push(
                        0,
                        Ev::Resize {
                            w: width,
                            h: height,
                        },
                    );
                }
                // RESUMED means "a live window exists" — JS may have been
                // blocked on it since boot, or rebinds its surface here on
                // resume-after-suspend. Never emit it without a window.
                events::push(0, Ev::Resumed);
            }
            Err(err) => downdraft_native_log::dd_log!(
                error,
                "window",
                "android create_window failed: {err}"
            ),
        }
    }
}

impl winit::application::ApplicationHandler for AndroidPump {
    fn resumed(&mut self, el: &dyn ActiveEventLoop) {
        self.resumed = true;
        self.try_create_window(el);
    }

    /// Android's explicit "native window exists" lifecycle point. This is the
    /// authoritative surface gate in winit 0.31; resumed() is only the
    /// activity lifecycle and may not imply a valid ANativeWindow.
    fn can_create_surfaces(&mut self, el: &dyn ActiveEventLoop) {
        self.resumed = true;
        self.try_create_window(el);
    }

    fn destroy_surfaces(&mut self, _el: &dyn ActiveEventLoop) {
        self.resumed = false;
        // Drop the window first — JS's suspend handler re-checks CTX.window
        // before dropping the wgpu surface against a stale ANativeWindow.
        if let Some(ctx) = CTX.lock().unwrap().as_mut() {
            ctx.window = None;
        }
        events::push(0, Ev::Suspended);
    }

    fn suspended(&mut self, _el: &dyn ActiveEventLoop) {
        self.resumed = false;
    }

    /// Wakeup sent by dd_window_create — if the loop is already resumed
    /// this is what actually creates the window (the request may arrive long
    /// after the first resumed). Deferred surface releases drain here too.
    fn proxy_wake_up(&mut self, el: &dyn ActiveEventLoop) {
        drain_surface_releases();
        self.try_create_window(el);
    }

    fn about_to_wait(&mut self, el: &dyn ActiveEventLoop) {
        drain_surface_releases();
        // EventLoopProxy is normally what wakes us for dd_window_create, but
        // Android can drop/ordering-lose that user event while the activity is
        // still in its first resume/relayout sequence. While resumed with an
        // unfulfilled request, keep a short timeout armed and retry from the
        // loop itself; once the window exists the loop returns to plain Wait.
        let waiting_for_window = self.resumed
            && REQ.lock().unwrap().is_some()
            && !CTX
                .lock()
                .unwrap()
                .as_ref()
                .is_some_and(|x| x.window.is_some());
        if waiting_for_window {
            el.set_control_flow(ControlFlow::WaitUntil(
                Instant::now() + Duration::from_millis(20),
            ));
            self.try_create_window(el);
        } else {
            el.set_control_flow(ControlFlow::Wait);
        }
    }

    fn window_event(
        &mut self,
        el: &dyn ActiveEventLoop,
        id: winit::window::WindowId,
        ev: WindowEvent,
    ) {
        if let Some(ctx) = CTX.lock().unwrap().as_mut() {
            events::translate_window_event(ctx, id, ev, el);
        }
    }

    fn device_event(
        &mut self,
        _el: &dyn ActiveEventLoop,
        _id: Option<winit::event::DeviceId>,
        ev: DeviceEvent,
    ) {
        if let Some(ctx) = CTX.lock().unwrap().as_mut() {
            events::translate_device_event(ctx, ev);
        }
    }
}

/// Push committed IME text into the same event queue native key input uses.
/// Called by the android-shell JNI bridge; not part of the JS ABI.
pub fn inject_ime_text(text: String) {
    if !text.is_empty() {
        events::push(0, Ev::Text(text));
    }
}

/// Translate an Android KeyEvent keycode into the SDL-derived wire keycode
/// space and queue it. Printable IME key events also carry their resolved
/// Unicode char as `logical`, so the JS DOM key is correct and the bridge can
/// emit the companion text event itself. Only the common keyboard keys need
/// translation here — committed text arrives through inject_ime_text.
pub fn inject_ime_key(android_keycode: i32, logical: i32, down: bool) {
    const KC_SC: i32 = 0x40000000;
    let (keycode, default_logical) = match android_keycode {
        19 => (KC_SC + 82, 0),  // DPAD_UP
        20 => (KC_SC + 81, 0),  // DPAD_DOWN
        21 => (KC_SC + 80, 0),  // DPAD_LEFT
        22 => (KC_SC + 79, 0),  // DPAD_RIGHT
        23 => (13, 13),         // DPAD_CENTER
        61 => (9, 9),           // TAB
        62 => (32, 32),         // SPACE
        66 => (13, 13),         // ENTER
        67 => (8, 0),           // DEL (backspace)
        68 => (96, 96),         // GRAVE
        69 => (45, 45),         // MINUS
        70 => (61, 61),         // EQUALS
        71 => (91, 91),         // LEFT_BRACKET
        72 => (93, 93),         // RIGHT_BRACKET
        73 => (92, 92),         // BACKSLASH
        74 => (59, 59),         // SEMICOLON
        75 => (39, 39),         // APOSTROPHE
        76 => (47, 47),         // SLASH
        81 => (43, 43),         // PLUS
        92 => (KC_SC + 75, 0),  // PAGE_UP
        93 => (KC_SC + 78, 0),  // PAGE_DOWN
        111 => (27, 0),         // ESCAPE
        112 => (127, 0),        // FORWARD_DEL
        122 => (KC_SC + 74, 0), // MOVE_HOME
        123 => (KC_SC + 77, 0), // MOVE_END
        124 => (KC_SC + 73, 0), // INSERT
        17 => (42, 42),         // STAR
        18 => (35, 35),         // POUND
        55 => (46, 46),         // PERIOD
        56 => (44, 44),         // COMMA
        c @ 7..=16 => {
            // KEYCODE_0 is 7; KEYCODE_1..9 are 8..16.
            let digit = if c == 7 { b'0' } else { b'0' + (c as u8) - 7 };
            (digit as i32, digit as i32)
        }
        c @ 29..=54 => {
            // KEYCODE_A..Z are contiguous.
            let ascii = b'a' + (c as u8) - 29;
            (ascii as i32, ascii as i32)
        }
        _ => return,
    };
    let logical = if logical > 0 {
        logical
    } else {
        default_logical
    };
    events::push(
        0,
        Ev::Key {
            down,
            keycode,
            logical,
            mods: 0,
            repeat: 0,
        },
    );
}

/// Record the JS window request and wake the app loop. The Window
/// materializes on the app thread when resumed + request have both landed;
/// RESUMED on the wire tells JS the surface is ready.
/// Returns 0 = accepted, 2 = already live.
#[no_mangle]
pub extern "C" fn dd_window_create(title: *const c_char, width: c_int, height: c_int) -> c_int {
    if CTX
        .lock()
        .unwrap()
        .as_ref()
        .is_some_and(|x| x.window.is_some())
    {
        return 0;
    }
    *REQ.lock().unwrap() = Some((cstr_title(title), width.max(1) as u32, height.max(1) as u32));
    if let Some(p) = PROXY.lock().unwrap().as_ref() {
        p.wake_up();
    }
    0
}

/// Called by the shell crate's android_main with the android_app handle.
/// Builds the Android-bound EventLoop and runs it — owns this thread for the
/// process lifetime (Android apps never return from the activity loop).
pub fn run_app(app: AndroidApp) -> ! {
    *APP.lock().unwrap() = Some(app.clone());
    let el = match EventLoop::builder().with_android_app(app).build() {
        Ok(el) => el,
        Err(err) => {
            downdraft_native_log::dd_log!(
                error,
                "window",
                "android EventLoop::build failed: {err}"
            );
            std::process::exit(1);
        }
    };
    *PROXY.lock().unwrap() = Some(el.create_proxy());
    choreo::start();
    if let Err(err) = el.run_app(AndroidPump { resumed: false }) {
        downdraft_native_log::dd_log!(error, "window", "run_app exited: {err}");
    }
    std::process::exit(0);
}

// ── Vsync (Choreographer) ───────────────────────────────────────────────────
//
// A dedicated thread owns an ALooper + AChoreographer: it can't share the app
// thread's looper (winit owns its poll cadence there) and the JS thread has
// no looper at all (libuv drives it). Frame callbacks push Ev::Vsync into the
// shared queue the JS pump drains — rAF dispatch then phase-aligns to the
// display's real refresh instead of a software 60Hz guess.
mod choreo {
    use super::*;

    const ALOOPER_PREPARE_ALLOW_NON_CALLBACKS: c_int = 1;

    type FrameCb = unsafe extern "C" fn(i64, *mut c_void);

    #[link(name = "android")]
    extern "C" {
        fn ALooper_prepare(opts: c_int) -> *mut c_void;
        fn ALooper_pollAll(
            timeout_ms: c_int,
            out_fd: *mut c_int,
            out_events: *mut c_int,
            out_data: *mut *mut c_void,
        ) -> c_int;
        fn ALooper_wake(looper: *mut c_void);
        fn AChoreographer_getInstance() -> *mut c_void;
        fn AChoreographer_postFrameCallback(ch: *mut c_void, cb: FrameCb, data: *mut c_void);
    }

    /// JS wants vsync ticks (has pending rAF callbacks). When false the
    /// callback chain is allowed to lapse — no wakeups while idle/suspended.
    static WANTED: AtomicBool = AtomicBool::new(false);
    /// A frame callback is registered and will fire — prevents double-posting.
    /// Only mutated on the choreographer thread, but read there after wake.
    static POSTED: AtomicBool = AtomicBool::new(false);
    static LOOPER: AtomicPtr<c_void> = AtomicPtr::new(std::ptr::null_mut());

    unsafe extern "C" fn frame_cb(nanos: i64, _data: *mut c_void) {
        POSTED.store(false, Ordering::Relaxed);
        events::push(0, Ev::Vsync { nanos });
        if WANTED.load(Ordering::Acquire) {
            AChoreographer_postFrameCallback(
                CH.load(Ordering::Relaxed),
                frame_cb,
                std::ptr::null_mut(),
            );
            POSTED.store(true, Ordering::Relaxed);
        }
    }

    static CH: AtomicPtr<c_void> = AtomicPtr::new(std::ptr::null_mut());

    pub fn start() {
        let _ = std::thread::Builder::new()
            .name("dd-vsync".into())
            .spawn(|| unsafe {
                let looper = ALooper_prepare(ALOOPER_PREPARE_ALLOW_NON_CALLBACKS);
                let ch = AChoreographer_getInstance();
                if looper.is_null() || ch.is_null() {
                    downdraft_native_log::dd_log!(
                        warn,
                        "window",
                        "choreographer unavailable — vsync ticks disabled"
                    );
                    return;
                }
                LOOPER.store(looper, Ordering::Release);
                CH.store(ch, Ordering::Release);
                loop {
                    // Frame callbacks dispatch inside this poll. The timeout
                    // self-heals any missed wake; WANTED transitions also wake
                    // via ALooper_wake below.
                    ALooper_pollAll(
                        500,
                        std::ptr::null_mut(),
                        std::ptr::null_mut(),
                        std::ptr::null_mut(),
                    );
                    if WANTED.load(Ordering::Acquire) && !POSTED.load(Ordering::Relaxed) {
                        AChoreographer_postFrameCallback(ch, frame_cb, std::ptr::null_mut());
                        POSTED.store(true, Ordering::Relaxed);
                    }
                }
            });
    }

    /// Called from the JS thread via FFI. Wakes the looper so a wanted→true
    /// edge arms the callback chain without waiting for the poll timeout.
    pub fn set_wanted(wanted: bool) {
        WANTED.store(wanted, Ordering::Release);
        let looper = LOOPER.load(Ordering::Acquire);
        if !looper.is_null() {
            unsafe { ALooper_wake(looper) };
        }
    }
}

/// Arm/disarm vsync ticks. No-op off-Android (the symbol exists on every
/// build so the JS side can call unconditionally).
#[no_mangle]
pub extern "C" fn dd_window_set_vsync_wanted(wanted: c_int) {
    choreo::set_wanted(wanted != 0);
}
