//! Global hotkeys. Linux/X11 uses XGrabKey on the root window over a
//! dedicated connection; Wayland uses the XDG GlobalShortcuts portal;
//! Windows/macOS use native hotkey registrations through the global-hotkey
//! crate. Every backend reports activations as Ev::Hotkey on the shared
//! event queue.

use std::ffi::{c_char, CStr};
use std::sync::atomic::{AtomicI32, Ordering};
#[cfg(target_os = "linux")]
use std::sync::{Mutex, OnceLock};

// Key modifier mask bits mirror XCB (Shift=1, Lock=2, Control=4,
// Mod1..5=8/16/32/64/128). JS maps accelerator strings onto these.
#[cfg(target_os = "linux")]
mod x11 {
    use super::super::events::{push, Ev};
    use std::collections::HashMap;
    use std::sync::mpsc::{channel, Sender};
    use std::thread;
    use std::time::Duration;
    use x11rb::connection::Connection;
    use x11rb::protocol::xproto::*;
    use x11rb::protocol::Event;
    use x11rb::rust_connection::RustConnection;

    const XCB_LOCK_MASK: u16 = 2;
    const XCB_MOD2_MASK: u16 = 16; // NumLock on virtually every layout

    enum Cmd {
        Grab {
            id: i32,
            mods: u16,
            keysym: u32,
            reply: Sender<i32>,
        },
        Ungrab {
            id: i32,
            reply: Sender<i32>,
        },
    }

    pub struct HotkeyMgr {
        tx: Sender<Cmd>,
    }

    /// Resolve a keysym to every keycode that produces it (keyboards map
    /// a keysym per group/shift column — grab them all).
    fn keycodes_for(conn: &RustConnection, keysym: u32) -> Vec<u8> {
        let setup = conn.setup();
        let lo = setup.min_keycode;
        let count = setup.max_keycode - lo + 1;
        let Ok(map) = conn.get_keyboard_mapping(lo, count) else {
            return Vec::new();
        };
        let Ok(reply) = map.reply() else {
            return Vec::new();
        };
        let per = reply.keysyms_per_keycode as usize;
        let mut out = Vec::new();
        for i in 0..count as usize {
            let kc = (lo as usize + i) as u8;
            if reply.keysyms[i * per..(i + 1) * per].contains(&keysym) {
                out.push(kc);
            }
        }
        out
    }

    fn run(conn: RustConnection, rx: std::sync::mpsc::Receiver<Cmd>) {
        let root = conn.setup().roots[0].root;
        // Grab-delivered KeyPresses still need the mask selected on the
        // grab window; KEY_PRESS on root is shareable (unlike the
        // exclusive SubstructureRedirect family).
        let _ = conn.change_window_attributes(
            root,
            &ChangeWindowAttributesAux::new().event_mask(EventMask::KEY_PRESS),
        );
        let _ = conn.flush();
        // id → (keycodes grabbed, base mods) for ungrab/re-grab bookkeeping.
        let mut grabs: HashMap<i32, (Vec<u8>, u16)> = HashMap::new();
        // (keycode, normalized mods) → id for event dispatch.
        let mut dispatch: HashMap<(u8, u16), i32> = HashMap::new();
        const VARIANTS: [u16; 4] = [
            0,
            XCB_LOCK_MASK,
            XCB_MOD2_MASK,
            XCB_LOCK_MASK | XCB_MOD2_MASK,
        ];

        loop {
            while let Ok(Some(ev)) = conn.poll_for_event() {
                if let Event::KeyPress(kp) = ev {
                    let norm = u16::from(kp.state) & !(XCB_LOCK_MASK | XCB_MOD2_MASK);
                    if let Some(&id) = dispatch.get(&(kp.detail, norm)) {
                        push(0, Ev::Hotkey { id });
                    }
                }
            }
            match rx.recv_timeout(Duration::from_millis(30)) {
                Ok(Cmd::Grab {
                    id,
                    mods,
                    keysym,
                    reply,
                }) => {
                    let keycodes = keycodes_for(&conn, keysym);
                    let mut ok = !keycodes.is_empty();
                    for &kc in &keycodes {
                        for extra in VARIANTS {
                            let m = mods | extra;
                            let ck = conn.grab_key(
                                false,
                                root,
                                ModMask::from(m),
                                kc,
                                GrabMode::ASYNC,
                                GrabMode::ASYNC,
                            );
                            match ck {
                                Ok(c) => {
                                    if let Err(e) = c.check() {
                                        downdraft_native_log::dd_log!(
                                            warn,
                                            "hotkey",
                                            "grab kc={kc} mods={m:#x}: {e}"
                                        );
                                        ok = false;
                                    }
                                }
                                Err(e) => {
                                    downdraft_native_log::dd_log!(
                                        warn,
                                        "hotkey",
                                        "grab kc={kc} mods={m:#x}: {e}"
                                    );
                                    ok = false;
                                }
                            }
                        }
                    }
                    if ok {
                        for &kc in &keycodes {
                            dispatch.insert((kc, mods), id);
                        }
                        grabs.insert(id, (keycodes, mods));
                    } else {
                        // Never leave a partial lock-variant grab behind after
                        // a conflict/error — without bookkeeping it would leak
                        // for the rest of the session.
                        for &kc in &keycodes {
                            for extra in VARIANTS {
                                let _ = conn.ungrab_key(kc, root, ModMask::from(mods | extra));
                            }
                        }
                    }
                    let _ = conn.flush();
                    let _ = reply.send(if ok { 0 } else { -1 });
                }
                Ok(Cmd::Ungrab { id, reply }) => {
                    if let Some((keycodes, mods)) = grabs.remove(&id) {
                        for kc in keycodes {
                            for extra in VARIANTS {
                                let _ = conn.ungrab_key(kc, root, ModMask::from(mods | extra));
                            }
                            dispatch.remove(&(kc, mods));
                        }
                        let _ = conn.flush();
                    }
                    let _ = reply.send(0);
                }
                Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {}
                Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => return,
            }
        }
    }

    pub fn spawn() -> Option<HotkeyMgr> {
        let (conn, _screen) = RustConnection::connect(None).ok()?;
        let (tx, rx) = channel::<Cmd>();
        thread::Builder::new()
            .name("hotkey-x11".into())
            .spawn(move || run(conn, rx))
            .ok()?;
        Some(HotkeyMgr { tx })
    }

    impl HotkeyMgr {
        pub fn grab(&self, mods: u16, keysym: u32, id: i32) -> i32 {
            let (reply, rx) = channel();
            if self
                .tx
                .send(Cmd::Grab {
                    id,
                    mods,
                    keysym,
                    reply,
                })
                .is_err()
            {
                return -1;
            }
            rx.recv_timeout(Duration::from_secs(2)).unwrap_or(-1)
        }

        pub fn ungrab(&self, id: i32) -> i32 {
            let (reply, rx) = channel();
            if self.tx.send(Cmd::Ungrab { id, reply }).is_err() {
                return -1;
            }
            rx.recv_timeout(Duration::from_secs(2)).unwrap_or(-1)
        }
    }
}

#[cfg(any(target_os = "windows", target_os = "macos"))]
mod native_hotkey {
    use super::super::events::{push, Ev};
    use global_hotkey::hotkey::HotKey;
    #[cfg(target_os = "macos")]
    use global_hotkey::GlobalHotKeyManager;
    use global_hotkey::{GlobalHotKeyEvent, HotKeyState};
    use muda::accelerator::Accelerator;
    use std::sync::atomic::{AtomicBool, Ordering};
    #[cfg(target_os = "windows")]
    use std::sync::mpsc::channel;
    use std::sync::Mutex;
    #[cfg(target_os = "macos")]
    use std::sync::OnceLock;
    use std::thread;
    #[cfg(target_os = "windows")]
    use std::time::Duration;

    static LIVE: Mutex<Vec<(i32, HotKey)>> = Mutex::new(Vec::new());
    static FORWARDER_STARTED: AtomicBool = AtomicBool::new(false);

    /// Parse the Electron-style accelerator using muda's physical-key parser.
    /// The returned id is DownDraft's registration id, not global-hotkey's
    /// chord-derived id — duplicate chords remain distinguishable in Ev::Hotkey.
    pub fn parse(accelerator: &str, id: i32) -> Option<HotKey> {
        let parsed = accelerator.parse::<Accelerator>().ok()?;
        let mut hotkey = HotKey::new(Some(parsed.modifiers()), parsed.key());
        hotkey.id = id as u32;
        Some(hotkey)
    }

    pub fn ensure_event_forwarder() {
        if FORWARDER_STARTED.swap(true, Ordering::SeqCst) {
            return;
        }
        let spawned = thread::Builder::new()
            .name("hotkey-events".into())
            .spawn(|| loop {
                let Ok(event) = GlobalHotKeyEvent::receiver().recv() else {
                    return;
                };
                if event.state == HotKeyState::Pressed {
                    push(
                        0,
                        Ev::Hotkey {
                            id: event.id as i32,
                        },
                    );
                }
            })
            .is_ok();
        if !spawned {
            FORWARDER_STARTED.store(false, Ordering::SeqCst);
        }
    }

    #[cfg(target_os = "windows")]
    pub(crate) mod windows_impl {
        use super::*;
        use global_hotkey::GlobalHotKeyManager;
        use std::cell::RefCell;

        thread_local! {
            // The manager's hidden window is thread-affine. It is created lazily
            // on the winit pump thread through LoopCmd, so WM_HOTKEY messages are
            // dispatched by the same OS message loop winit already runs.
            static MANAGER: RefCell<Option<GlobalHotKeyManager>> = RefCell::new(None);
        }

        pub fn register_on_loop(hotkey: HotKey) -> i32 {
            MANAGER.with(|cell| {
                let mut slot = cell.borrow_mut();
                if slot.is_none() {
                    *slot = GlobalHotKeyManager::new().ok();
                }
                match slot.as_ref().map(|manager| manager.register(hotkey)) {
                    Some(Ok(())) => 0,
                    Some(Err(err)) => {
                        downdraft_native_log::dd_log!(
                            warn,
                            "hotkey",
                            "Windows RegisterHotKey failed for {hotkey}: {err}"
                        );
                        -2
                    }
                    None => -1,
                }
            })
        }

        pub fn unregister_on_loop(hotkey: HotKey) -> i32 {
            MANAGER.with(|cell| {
                let slot = cell.borrow();
                match slot.as_ref().map(|manager| manager.unregister(hotkey)) {
                    Some(Ok(())) => 0,
                    Some(Err(err)) => {
                        downdraft_native_log::dd_log!(
                            warn,
                            "hotkey",
                            "Windows UnregisterHotKey failed for {hotkey}: {err}"
                        );
                        -2
                    }
                    None => -1,
                }
            })
        }
    }

    #[cfg(target_os = "windows")]
    pub fn register(accelerator: &str, id: i32) -> i32 {
        let Some(hotkey) = parse(accelerator, id) else {
            return -2;
        };
        ensure_event_forwarder();
        if !super::super::ensure_pump() {
            return -1;
        }
        let (reply, rx) = channel();
        if !super::super::post_loop_cmd(super::super::LoopCmd::HotkeyRegister { hotkey, reply }) {
            return -1;
        }
        if rx.recv_timeout(Duration::from_secs(2)) != Ok(0) {
            return -2;
        }
        let mut live = LIVE.lock().unwrap();
        live.retain(|(existing, _)| *existing != id);
        live.push((id, hotkey));
        id
    }

    #[cfg(target_os = "windows")]
    pub fn unregister(id: i32) -> i32 {
        let hotkey = {
            let mut live = LIVE.lock().unwrap();
            let Some(pos) = live.iter().position(|(existing, _)| *existing == id) else {
                return 0;
            };
            live.remove(pos).1
        };
        let (reply, rx) = channel();
        if !super::super::post_loop_cmd(super::super::LoopCmd::HotkeyUnregister { hotkey, reply }) {
            return -1;
        }
        rx.recv_timeout(Duration::from_secs(2)).unwrap_or(-1)
    }

    #[cfg(target_os = "macos")]
    fn manager() -> Option<&'static GlobalHotKeyManager> {
        static MANAGER: OnceLock<Option<GlobalHotKeyManager>> = OnceLock::new();
        MANAGER
            .get_or_init(|| GlobalHotKeyManager::new().ok())
            .as_ref()
    }

    #[cfg(target_os = "macos")]
    pub fn register(accelerator: &str, id: i32) -> i32 {
        let Some(hotkey) = parse(accelerator, id) else {
            return -2;
        };
        let Some(manager) = manager() else {
            return -1;
        };
        ensure_event_forwarder();
        match manager.register(hotkey) {
            Ok(()) => {
                let mut live = LIVE.lock().unwrap();
                live.retain(|(existing, _)| *existing != id);
                live.push((id, hotkey));
                id
            }
            Err(err) => {
                downdraft_native_log::dd_log!(
                    warn,
                    "hotkey",
                    "macOS RegisterEventHotKey failed for {hotkey}: {err}"
                );
                -2
            }
        }
    }

    #[cfg(target_os = "macos")]
    pub fn unregister(id: i32) -> i32 {
        let hotkey = {
            let mut live = LIVE.lock().unwrap();
            let Some(pos) = live.iter().position(|(existing, _)| *existing == id) else {
                return 0;
            };
            live.remove(pos).1
        };
        manager().map_or(-1, |manager| match manager.unregister(hotkey) {
            Ok(()) => 0,
            Err(_) => -2,
        })
    }
}

#[cfg(target_os = "windows")]
pub(crate) fn windows_register_on_loop(
    hotkey: global_hotkey::hotkey::HotKey,
    reply: std::sync::mpsc::Sender<i32>,
) {
    let _ = reply.send(native_hotkey::windows_impl::register_on_loop(hotkey));
}

#[cfg(target_os = "windows")]
pub(crate) fn windows_unregister_on_loop(
    hotkey: global_hotkey::hotkey::HotKey,
    reply: std::sync::mpsc::Sender<i32>,
) {
    let _ = reply.send(native_hotkey::windows_impl::unregister_on_loop(hotkey));
}

#[cfg(target_os = "linux")]
static MGR: OnceLock<Option<x11::HotkeyMgr>> = OnceLock::new();

#[cfg(target_os = "linux")]
fn manager() -> Option<&'static x11::HotkeyMgr> {
    MGR.get_or_init(x11::spawn).as_ref()
}

static NEXT_ID: AtomicI32 = AtomicI32::new(1);
/// Tracks live X11 grab ids so ungrab is a safe no-op on unknown ids.
#[cfg(target_os = "linux")]
static LIVE: Mutex<Vec<i32>> = Mutex::new(Vec::new());

#[cfg(target_os = "linux")]
fn register_x11(mods: u32, keysym: u32) -> i32 {
    if keysym == 0 {
        return -2;
    }
    let Some(mgr) = manager() else { return -1 };
    let id = NEXT_ID.fetch_add(1, Ordering::Relaxed);
    if mgr.grab(mods as u16, keysym, id) == 0 {
        LIVE.lock().unwrap().push(id);
        return id;
    }
    -2
}

#[cfg(target_os = "linux")]
fn unregister_x11(id: i32) -> i32 {
    let mut live = LIVE.lock().unwrap();
    let Some(pos) = live.iter().position(|&v| v == id) else {
        return 0;
    };
    live.remove(pos);
    drop(live);
    manager().map_or(-1, |m| m.ungrab(id))
}

#[cfg(target_os = "linux")]
fn wayland_session() -> bool {
    let session_type = std::env::var("XDG_SESSION_TYPE")
        .unwrap_or_default()
        .to_lowercase();
    if session_type == "x11" {
        return false;
    }
    session_type == "wayland"
        || std::env::var_os("WAYLAND_DISPLAY").is_some_and(|value| !value.is_empty())
}

fn read_cstr(ptr: *const c_char) -> String {
    if ptr.is_null() {
        String::new()
    } else {
        unsafe { CStr::from_ptr(ptr) }
            .to_string_lossy()
            .into_owned()
    }
}

/// Legacy X11 grab entrypoint. Kept for ABI compatibility with pre-portal JS;
/// new code uses dd_hotkey_register so the backend can choose X11, the
/// Wayland portal, or the platform-native hotkey API.
#[no_mangle]
pub extern "C" fn dd_hotkey_grab(mods: u32, keysym: u32) -> i32 {
    #[cfg(target_os = "linux")]
    {
        register_x11(mods, keysym)
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = (mods, keysym);
        -1
    }
}

/// Register an accelerator. JS supplies both parsed forms because physical-key
/// parsing is platform-shaped: `mods`/`keysym` serve X11, while `xdg_trigger`
/// is the Freedesktop trigger string used by the Wayland portal. Windows and
/// macOS parse `accelerator` natively. Returns a positive registration id, or
/// <=0 for invalid/unsupported/failed registration. Portal registration means
/// the request was accepted by the background actor; compositor consent and
/// final binding are inherently asynchronous.
#[no_mangle]
pub extern "C" fn dd_hotkey_register(
    accelerator: *const c_char,
    xdg_trigger: *const c_char,
    description: *const c_char,
    mods: u32,
    keysym: u32,
) -> i32 {
    let accelerator = read_cstr(accelerator);
    let xdg_trigger = read_cstr(xdg_trigger);
    let description = read_cstr(description);
    if accelerator.trim().is_empty() {
        return -2;
    }

    #[cfg(target_os = "linux")]
    {
        if wayland_session() {
            if xdg_trigger.trim().is_empty() {
                return -2;
            }
            let id = NEXT_ID.fetch_add(1, Ordering::Relaxed);
            let description = if description.trim().is_empty() {
                format!("Application shortcut ({accelerator})")
            } else {
                description
            };
            return if super::hotkey_portal::register(id, &xdg_trigger, &description) {
                id
            } else {
                -1
            };
        }
        return register_x11(mods, keysym);
    }

    #[cfg(any(target_os = "windows", target_os = "macos"))]
    {
        let _ = (xdg_trigger, description, mods, keysym);
        let id = NEXT_ID.fetch_add(1, Ordering::Relaxed);
        return native_hotkey::register(&accelerator, id);
    }

    #[cfg(not(any(target_os = "linux", target_os = "windows", target_os = "macos")))]
    {
        let _ = (accelerator, xdg_trigger, description, mods, keysym);
        -1
    }
}

/// Release a hotkey registration. No-op for unknown ids.
#[no_mangle]
pub extern "C" fn dd_hotkey_unregister(id: i32) -> i32 {
    #[cfg(target_os = "linux")]
    {
        if super::hotkey_portal::is_live(id) {
            return if super::hotkey_portal::unregister(id) {
                0
            } else {
                -1
            };
        }
        return unregister_x11(id);
    }
    #[cfg(any(target_os = "windows", target_os = "macos"))]
    {
        return native_hotkey::unregister(id);
    }
    #[cfg(not(any(target_os = "linux", target_os = "windows", target_os = "macos")))]
    {
        let _ = id;
        0
    }
}

/// Legacy unregister alias retained for the pre-portal JS FFI surface.
#[no_mangle]
pub extern "C" fn dd_hotkey_ungrab(id: i32) -> i32 {
    dd_hotkey_unregister(id)
}
