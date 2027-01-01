//! Event translation: winit events → flat DD_WINDOW_EVENT_* wire format.
//!
//! Queue model: winit's pump delivers a burst of
//! events which we enqueue translated; each dd_window_poll_event call pops
//! one and writes its int/float/char slots.

use super::{window_by_id, Ctx, KMOD_ALT, KMOD_CTRL, KMOD_GUI, KMOD_SHIFT};
use std::collections::{HashMap, VecDeque};
use std::ffi::{c_char, c_int, c_void};
use std::ptr;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Condvar, LazyLock, Mutex};
use std::time::{Duration, Instant};
use winit::data_transfer::{DataTransferId, TypeHint};
use winit::dpi::PhysicalPosition;
use winit::event::{
    ButtonSource, DeviceEvent, ElementState, Ime, MouseButton, MouseScrollDelta, PointerKind,
    PointerSource, WindowEvent,
};
use winit::event_loop::{AsyncRequestSerial, DndAction};
use winit::window::{CursorGrabMode, WindowId};

pub const NONE: i32 = 0;
const QUIT: i32 = 1;
const KEY_DOWN: i32 = 2;
const KEY_UP: i32 = 3;
const MOUSE_MOVE: i32 = 4;
const MOUSE_DOWN: i32 = 5;
const MOUSE_UP: i32 = 6;
const WHEEL: i32 = 7;
const RESIZE: i32 = 8;
const TEXT_INPUT: i32 = 9;
const FOCUS_LOST: i32 = 10;
const MOVED: i32 = 11;
const DROP_FILE: i32 = 12;
const FOCUS_GAINED: i32 = 13;
const SCALE_CHANGED: i32 = 14;
const TOUCH: i32 = 15;
const SUSPENDED: i32 = 16;
const RESUMED: i32 = 17;
const VSYNC: i32 = 18;
/// Secondary-window close request — the OS chrome/X on a non-primary
/// window. JS routes it to that window's handler (primary's close is QUIT).
/// The wid travels in slot 15 like every other event.
const WINDOW_CLOSE: i32 = 19;
/// Global hotkey fired — id in slot 0, wid meaningless (always 0).
const HOTKEY: i32 = 20;
/// Vetoable close request — only pushed when the owning window has
/// dd_window_secondary_set_close_intercept armed. The window stays mapped;
/// JS decides (veto → nothing, accept → destroy/request_quit).
const CLOSE_REQUEST: i32 = 21;
/// OS reports the window fully occluded (slot0 = 1) or revealed (0).
/// Delivered where winit reports WindowEvent::Occluded (Wayland, macOS,
/// Android); absent elsewhere.
const OCCLUDED: i32 = 22;
/// System/window theme changed — slot0 = 0 unknown, 1 light, 2 dark.
const THEME_CHANGED: i32 = 23;
/// A detached dd_dialog_* file-picker request completed — slot0 = req_id,
/// slot1 = kind (0 cancel, 1 ok, 2 error). Paths are too long for slots:
/// JS pulls them with dd_dialog_result_paths. wid is meaningless (0).
const DIALOG_RESULT: i32 = 24;
/// A native menu item was activated (muda). The item id is a string —
/// JS pulls it with dd_menu_next_action (FIFO, one id per event).
/// wid is meaningless (0).
const MENU_ACTION: i32 = 25;
/// A tray-icon event — slot0 kind (1 click, 2 dclick, 3 enter, 4 move,
/// 5 leave), slot1 button (0 none, 1 left, 2 right, 3 middle), slot2
/// state (0 up, 1 down), slot3/4 = physical x/y. wid is meaningless (0).
const TRAY_EVENT: i32 = 26;
/// IME preedit/marked text changed — payload id in slot14, byte-wise cursor
/// start/end in slots 0/1 (-1 when hidden). Empty text clears composition.
const IME_PREEDIT: i32 = 27;

/// Line-detent approximation for pixel-precise scroll deltas (PixelDelta
/// arrives from touchpads; the wire format always reports line units).
const PIXELS_PER_LINE: f32 = 16.0;

pub enum Ev {
    Quit,
    Key {
        down: bool,
        keycode: i32,
        /// Codepoint of the resolved logical character (layout + modifiers
        /// applied — "A" under Shift, "é" on AZERTY), 0 for non-character
        /// keys. The keycode stays unshifted for scancode-style matching;
        /// JS needs this to synthesize a DOM-correct `key`/insert text.
        logical: i32,
        mods: i32,
        repeat: i32,
    },
    MouseMove {
        x: i32,
        y: i32,
        xrel: i32,
        yrel: i32,
        buttons: i32,
        mods: i32,
    },
    MouseBtn {
        down: bool,
        x: i32,
        y: i32,
        button: i32,
        buttons: i32,
        mods: i32,
    },
    Wheel {
        dx: f32,
        dy: f32,
        mods: i32,
        mx: i32,
        my: i32,
    },
    Resize {
        w: i32,
        h: i32,
    },
    Focused {
        gained: bool,
    },
    Moved {
        x: i32,
        y: i32,
    },
    ScaleChanged {
        scale: f64,
    },
    /// Touch contact. phase: 0=down 1=move 2=up 3=cancel (mirrors winit's
    /// TouchPhase order). id is winit's per-pointer id.
    Touch {
        phase: i32,
        id: i32,
        x: i32,
        y: i32,
    },
    /// App suspended — the OS destroyed the surface (Android). JS must drop
    /// the wgpu surface; the window is re-created on the next Resumed.
    #[cfg_attr(not(target_os = "android"), allow(dead_code))]
    Suspended,
    /// App resumed — a fresh window exists again (Android). JS should
    /// re-create its wgpu surface.
    #[cfg_attr(not(target_os = "android"), allow(dead_code))]
    Resumed,
    /// Close requested on a secondary window — routed by wid, never a Quit.
    WindowClose,
    /// Vetoable close request (close_intercept armed) — the window stays
    /// mapped; JS chooses whether anything closes.
    CloseRequest,
    /// Window fully occluded (true) or revealed (false) — platform coverage
    /// is whatever winit reports (Wayland/macOS/Android).
    Occluded(bool),
    /// System or window theme changed — 0 unknown, 1 light, 2 dark.
    ThemeChanged(i32),
    /// A dd_dialog_* picker finished — req_id + result kind. Pushed by
    /// dialog.rs's detached rfd threads; not window-scoped (wid 0).
    #[cfg_attr(target_os = "android", allow(dead_code))]
    DialogResult {
        req_id: i32,
        kind: i32,
    },
    /// A native menu item was activated — id pulled via
    /// dd_menu_next_action. Not window-scoped (wid 0).
    #[cfg_attr(target_os = "android", allow(dead_code))]
    MenuAction,
    /// A tray-icon event — kind/button/state/x/y in slots 0-4. Pushed by
    /// tray.rs's TrayIconEvent handler; not window-scoped (wid 0).
    #[cfg_attr(target_os = "android", allow(dead_code))]
    TrayEvent {
        kind: i32,
        button: i32,
        state: i32,
        x: i32,
        y: i32,
    },
    /// Global hotkey pressed — carries the grab id from
    /// dd_hotkey_grab. Not window-scoped.
    Hotkey {
        id: i32,
    },
    /// Vsync tick from the Android Choreographer — frameTimeNanos (the frame's
    /// vsync timestamp in SystemClock nanos) carried as the payload. The JS
    /// pump dispatches rAF on these when present instead of its software
    /// timer, so frame production is phase-aligned to the display.
    #[cfg_attr(not(target_os = "android"), allow(dead_code))]
    Vsync {
        nanos: i64,
    },
    /// One dropped file. Raw host path bytes (exact on Unix; UTF-8 elsewhere)
    /// are parked in DROP_PAYLOADS and pulled by payload id (slot14) with
    /// dd_window_drop_path; bytes 0..55 only carry a bounded lossy preview.
    Drop(Vec<u8>),
    Text(String),
    ImePreedit {
        text: String,
        cursor: Option<(usize, usize)>,
    },
}

// Shared across threads: the winit loop runs on a non-JS thread everywhere
// except macOS (app thread on Android, pump thread on Linux/Windows) while
// dd_window_poll_event/wait_event are called from the JS thread — pushers
// and takers genuinely contend.
static QUEUE: Mutex<VecDeque<Queued>> = Mutex::new(VecDeque::new());

/// Lock QUEUE even when a previous panic poisoned the mutex — event
/// delivery must outlive any single bad take.
fn queue_guard() -> std::sync::MutexGuard<'static, VecDeque<Queued>> {
    QUEUE.lock().unwrap_or_else(|e| e.into_inner())
}
static NOTIFY: Condvar = Condvar::new();

/// Drop paths do not fit the fixed 64-byte event buffer. The event carries a
/// small id in its integer slots; JS pulls the full raw path bytes out-of-band
/// with dd_window_drop_path. Entries are consumed on pull and capped so an
/// app that never handles a drop cannot grow the queue without bound.
static DROP_PAYLOADS: Mutex<VecDeque<(u32, Vec<u8>)>> = Mutex::new(VecDeque::new());
static NEXT_DROP_ID: AtomicU64 = AtomicU64::new(0);
const DROP_PAYLOAD_CAP: usize = 128;
/// Legacy inline preview budget. Slot 15 (bytes 60..64) is the window handle —
/// keeping the preview under byte 56 preserves multi-window routing even for
/// consumers that still read the old inline representation.
const DROP_INLINE_MAX: usize = 55;

fn drop_payload_insert(path: Vec<u8>) -> u32 {
    let mut q = DROP_PAYLOADS.lock().unwrap_or_else(|e| e.into_inner());
    // Keep ids in the positive i32 range: slot14 is a signed wire integer.
    // The cap makes collision avoidance effectively constant-time even across
    // counter wraparound.
    let id = loop {
        let raw = NEXT_DROP_ID.fetch_add(1, Ordering::Relaxed);
        let id = (raw % 0x7fff_ffff) as u32 + 1;
        if !q.iter().any(|(pid, _)| *pid == id) {
            break id;
        }
    };
    while q.len() >= DROP_PAYLOAD_CAP {
        q.pop_front();
    }
    q.push_back((id, path));
    id
}

fn drop_payload_len(id: u32) -> Option<usize> {
    DROP_PAYLOADS
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .iter()
        .find(|(pid, _)| *pid == id)
        .map(|(_, path)| path.len())
}

fn drop_payload_take(id: u32) -> Option<Vec<u8>> {
    let mut q = DROP_PAYLOADS.lock().unwrap_or_else(|e| e.into_inner());
    let idx = q.iter().position(|(pid, _)| *pid == id)?;
    q.remove(idx).map(|(_, path)| path)
}

fn drop_payloads_clear() {
    DROP_PAYLOADS
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clear();
}

// Committed text and IME preedit strings have the same fixed-record problem as
// drop paths. Keep them in a small independent payload queue; slot14 carries
// the id and dd_window_text_payload pulls exact UTF-8 bytes out-of-band.
static TEXT_PAYLOADS: Mutex<VecDeque<(u32, Vec<u8>)>> = Mutex::new(VecDeque::new());
static NEXT_TEXT_ID: AtomicU64 = AtomicU64::new(0);
const TEXT_PAYLOAD_CAP: usize = 256;

fn text_payload_insert(text: Vec<u8>) -> u32 {
    let mut q = TEXT_PAYLOADS.lock().unwrap_or_else(|e| e.into_inner());
    let id = loop {
        let raw = NEXT_TEXT_ID.fetch_add(1, Ordering::Relaxed);
        let id = (raw % 0x7fff_ffff) as u32 + 1;
        if !q.iter().any(|(pid, _)| *pid == id) {
            break id;
        }
    };
    while q.len() >= TEXT_PAYLOAD_CAP {
        q.pop_front();
    }
    q.push_back((id, text));
    id
}

fn text_payload_len(id: u32) -> Option<usize> {
    TEXT_PAYLOADS
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .iter()
        .find(|(pid, _)| *pid == id)
        .map(|(_, text)| text.len())
}

fn text_payload_take(id: u32) -> Option<Vec<u8>> {
    let mut q = TEXT_PAYLOADS.lock().unwrap_or_else(|e| e.into_inner());
    let idx = q.iter().position(|(pid, _)| *pid == id)?;
    q.remove(idx).map(|(_, text)| text)
}

fn text_payloads_clear() {
    TEXT_PAYLOADS
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clear();
}

/// Key-event text is insertion text only when it carries printable
/// characters. Several platforms report editor control keys as control
/// characters here (Backspace → \u{8}, Delete → \u{7f}); forwarding those as
/// TEXTINPUT inserts tofu after the keydown already performed the edit.
fn key_insertion_text(text: &str) -> Option<String> {
    if text.is_empty() {
        return None;
    }
    if !text.chars().any(|c| c.is_control()) {
        return Some(text.to_string());
    }
    let filtered = text.chars().filter(|c| !c.is_control()).collect::<String>();
    (!filtered.is_empty()).then_some(filtered)
}

/// Copy at most max_bytes of a UTF-8 string without splitting a codepoint.
fn copy_utf8_prefix(out: *mut u8, s: &str, max_bytes: usize) {
    let bytes = s.as_bytes();
    let mut n = bytes.len().min(max_bytes);
    while n > 0 && !s.is_char_boundary(n) {
        n -= 1;
    }
    unsafe {
        ptr::copy_nonoverlapping(bytes.as_ptr(), out, n);
        *out.add(n) = 0;
    }
}

/// Pull the full path for a DROP_FILE event. snprintf semantics: out=null or
/// max_len=0 sizes without consuming; a copying pull consumes the payload so
/// repeat pulls return 0. Returns the required byte count including the NUL.
#[no_mangle]
pub extern "C" fn dd_window_drop_path(id: c_int, out: *mut c_char, max_len: u32) -> c_int {
    if id <= 0 {
        if !out.is_null() && max_len > 0 {
            unsafe { *out = 0 };
        }
        return 0;
    }
    let id = id as u32;
    if out.is_null() || max_len == 0 {
        return drop_payload_len(id).map(|n| n as c_int + 1).unwrap_or(0);
    }
    let Some(path) = drop_payload_take(id) else {
        unsafe { *out = 0 };
        return 0;
    };
    let bytes = &path[..];
    let needed = bytes.len() + 1;
    let cap = max_len as usize;
    let n = bytes.len().min(cap.saturating_sub(1));
    unsafe {
        ptr::copy_nonoverlapping(bytes.as_ptr(), out as *mut u8, n);
        *out.add(n) = 0;
    }
    needed as c_int
}

/// Pull exact UTF-8 bytes for a TEXT_INPUT or IME_PREEDIT payload. snprintf
/// semantics match dd_window_drop_path: out=null/max_len=0 sizes without
/// consuming; a copying pull consumes. Return includes the terminating NUL.
#[no_mangle]
pub extern "C" fn dd_window_text_payload(id: c_int, out: *mut c_char, max_len: u32) -> c_int {
    if id <= 0 {
        if !out.is_null() && max_len > 0 {
            unsafe { *out = 0 };
        }
        return 0;
    }
    let id = id as u32;
    if out.is_null() || max_len == 0 {
        return text_payload_len(id).map(|n| n as c_int + 1).unwrap_or(0);
    }
    let Some(text) = text_payload_take(id) else {
        unsafe { *out = 0 };
        return 0;
    };
    let needed = text.len() + 1;
    let cap = max_len as usize;
    let n = text.len().min(cap.saturating_sub(1));
    unsafe {
        ptr::copy_nonoverlapping(text.as_ptr(), out as *mut u8, n);
        *out.add(n) = 0;
    }
    needed as c_int
}

struct Queued {
    /// Window handle the event belongs to — 0 for the primary window, else
    /// the handle dd_window_secondary_create returned. Stamped into event slot
    /// 15 so JS routes multi-window traffic without a second queue.
    wid: u32,
    ev: Ev,
    /// Queue-entry stamp — queue residency (at → take) IS the cross-thread
    /// wake latency the pump/condvar design exists to minimize, and it's
    /// the number the pump stats report.
    at: Instant,
}

// ── Pump stats ────────────────────────────────────────────────────────────
// Cumulative counters exported via dd_window_pump_stats — the JS runLoop
// diffs them per stats interval. All relaxed atomic ops; a few nanoseconds
// per event is noise next to a winit dispatch.

static STAT_DELIVERED: AtomicU64 = AtomicU64::new(0);
static STAT_TIMEOUTS: AtomicU64 = AtomicU64::new(0);
static STAT_RESIDENCY_US: AtomicU64 = AtomicU64::new(0);
static STAT_MAX_RESIDENCY_US: AtomicU64 = AtomicU64::new(0);

fn record_take(ev: Option<Queued>) -> Option<(u32, Ev)> {
    match ev {
        Some(q) => {
            let us = q.at.elapsed().as_micros() as u64;
            STAT_DELIVERED.fetch_add(1, Ordering::Relaxed);
            STAT_RESIDENCY_US.fetch_add(us, Ordering::Relaxed);
            STAT_MAX_RESIDENCY_US.fetch_max(us, Ordering::Relaxed);
            Some((q.wid, q.ev))
        }
        None => {
            STAT_TIMEOUTS.fetch_add(1, Ordering::Relaxed);
            None
        }
    }
}

/// Snapshot [delivered, timeouts, residency_us_total, residency_us_max].
/// Non-resetting — callers diff snapshots; a racing push may land between
/// reads but the counters only ever grow. Writes 0s on null.
#[no_mangle]
pub extern "C" fn dd_window_pump_stats(out: *mut i64) {
    if out.is_null() {
        return;
    }
    unsafe {
        *out.add(0) = STAT_DELIVERED.load(Ordering::Relaxed) as i64;
        *out.add(1) = STAT_TIMEOUTS.load(Ordering::Relaxed) as i64;
        *out.add(2) = STAT_RESIDENCY_US.load(Ordering::Relaxed) as i64;
        *out.add(3) = STAT_MAX_RESIDENCY_US.load(Ordering::Relaxed) as i64;
    }
}

pub fn push(wid: u32, ev: Ev) {
    queue_guard().push_back(Queued {
        wid,
        ev,
        at: Instant::now(),
    });
    NOTIFY.notify_one();
}

pub fn take() -> Option<(u32, Ev)> {
    record_take(queue_guard().pop_front())
}

/// Block up to `timeout` for an event to arrive (wait_event on every
/// queue-driven platform — Android and the desktop pump thread).
#[cfg_attr(target_os = "macos", allow(dead_code))]
pub fn take_timeout(timeout: Duration) -> Option<(u32, Ev)> {
    let mut guard = queue_guard();
    if guard.is_empty() {
        let (g, _) = NOTIFY
            .wait_timeout(guard, timeout)
            .unwrap_or_else(|e| e.into_inner());
        guard = g;
    }
    record_take(guard.pop_front())
}

pub fn clear() {
    queue_guard().clear();
    drop_payloads_clear();
    text_payloads_clear();
}

/// Write one queued event into the caller's out_data buffer. Returns the
/// DD_WINDOW_EVENT_* type code (NONE for no event). `wid` (the owning window
/// handle — 0 = primary) is stamped into int slot 15 for every event type;
/// the 64-byte JS buffer leaves it untouched/unread on old shims.
pub fn write(wid: u32, ev: Ev, out_data: *mut c_void) -> i32 {
    if out_data.is_null() {
        return NONE;
    }
    let iout = out_data as *mut i32;
    let fout = out_data as *mut f32;
    unsafe {
        *iout.add(15) = wid as i32;
        match ev {
            Ev::Quit => QUIT,
            Ev::Key {
                down,
                keycode,
                logical,
                mods,
                repeat,
            } => {
                *iout.add(0) = keycode;
                *iout.add(1) = mods;
                *iout.add(2) = if down { repeat } else { 0 };
                *iout.add(3) = logical;
                if down {
                    KEY_DOWN
                } else {
                    KEY_UP
                }
            }
            Ev::MouseMove {
                x,
                y,
                xrel,
                yrel,
                buttons,
                mods,
            } => {
                *iout.add(0) = x;
                *iout.add(1) = y;
                *iout.add(2) = xrel;
                *iout.add(3) = yrel;
                *iout.add(4) = buttons;
                *iout.add(5) = mods;
                MOUSE_MOVE
            }
            Ev::MouseBtn {
                down,
                x,
                y,
                button,
                buttons,
                mods,
            } => {
                *iout.add(0) = x;
                *iout.add(1) = y;
                *iout.add(2) = button;
                *iout.add(3) = buttons;
                *iout.add(4) = mods;
                if down {
                    MOUSE_DOWN
                } else {
                    MOUSE_UP
                }
            }
            Ev::Wheel {
                dx,
                dy,
                mods,
                mx,
                my,
            } => {
                *fout.add(0) = dx;
                *fout.add(1) = dy;
                *iout.add(2) = mods;
                *iout.add(3) = mx;
                *iout.add(4) = my;
                WHEEL
            }
            Ev::Resize { w, h } => {
                *iout.add(0) = w;
                *iout.add(1) = h;
                RESIZE
            }
            Ev::Focused { gained } => {
                if gained {
                    FOCUS_GAINED
                } else {
                    FOCUS_LOST
                }
            }
            Ev::Moved { x, y } => {
                *iout.add(0) = x;
                *iout.add(1) = y;
                MOVED
            }
            Ev::ScaleChanged { scale } => {
                *fout.add(0) = scale as f32;
                SCALE_CHANGED
            }
            Ev::Touch { phase, id, x, y } => {
                *iout.add(0) = phase;
                *iout.add(1) = x;
                *iout.add(2) = y;
                *iout.add(3) = id;
                TOUCH
            }
            Ev::Suspended => SUSPENDED,
            Ev::Resumed => RESUMED,
            Ev::WindowClose => WINDOW_CLOSE,
            Ev::CloseRequest => CLOSE_REQUEST,
            Ev::Occluded(o) => {
                *iout.add(0) = if o { 1 } else { 0 };
                OCCLUDED
            }
            Ev::ThemeChanged(code) => {
                *iout.add(0) = code;
                THEME_CHANGED
            }
            Ev::DialogResult { req_id, kind } => {
                *iout.add(0) = req_id;
                *iout.add(1) = kind;
                DIALOG_RESULT
            }
            Ev::MenuAction => MENU_ACTION,
            Ev::TrayEvent {
                kind,
                button,
                state,
                x,
                y,
            } => {
                *iout.add(0) = kind;
                *iout.add(1) = button;
                *iout.add(2) = state;
                *iout.add(3) = x;
                *iout.add(4) = y;
                TRAY_EVENT
            }
            Ev::Hotkey { id } => {
                *iout.add(0) = id;
                HOTKEY
            }
            Ev::Vsync { nanos } => {
                // Wrapping u32 microseconds — deltas between ticks are what
                // matter (refresh derivation); uint32 wrap subtraction keeps
                // them exact. nanos/1e3 wraps at ~71min, deltas stay <2^31.
                *iout.add(0) = (nanos / 1_000) as i32;
                VSYNC
            }
            Ev::Drop(path) => {
                // Legacy consumers read inline UTF-8 text. Lossy conversion is
                // fine for this preview — current consumers pull the exact
                // bytes through slot14 + dd_window_drop_path.
                let preview = String::from_utf8_lossy(&path);
                copy_utf8_prefix(out_data as *mut u8, &preview, DROP_INLINE_MAX);
                let id = drop_payload_insert(path);
                *iout.add(14) = id as i32;
                DROP_FILE
            }
            Ev::Text(s) => {
                write_cstr(out_data as *mut u8, &s, 31);
                let id = text_payload_insert(s.into_bytes());
                *iout.add(14) = id as i32;
                TEXT_INPUT
            }
            Ev::ImePreedit { text, cursor } => {
                write_cstr(out_data as *mut u8, &text, 31);
                let id = text_payload_insert(text.into_bytes());
                *iout.add(14) = id as i32;
                *iout.add(0) = cursor
                    .map(|(start, _)| start.min(i32::MAX as usize) as i32)
                    .unwrap_or(-1);
                *iout.add(1) = cursor
                    .map(|(_, end)| end.min(i32::MAX as usize) as i32)
                    .unwrap_or(-1);
                IME_PREEDIT
            }
        }
    }
}

unsafe fn write_cstr(out: *mut u8, s: &str, max: usize) {
    let bytes = s.as_bytes();
    let n = bytes.len().min(max);
    ptr::copy_nonoverlapping(bytes.as_ptr(), out, n);
    *out.add(n) = 0;
}

// ── Drag-and-drop data-transfer state ────────────────────────────────────
//
// winit 0.31 no longer delivers one synchronous DroppedFile(path) event.
// File drops are an async data transfer: DragEntered/DragDropped identify
// the transfer, fetch_data_transfer requests text/uri-list, and the bytes
// arrive later as DataTransferReceived. Preserve the established wire ABI by
// expanding each resulting file URI into the existing one-Drop-event-per-file
// sequence (full raw path bytes still travel through DROP_PAYLOADS).

struct DragState {
    wid: u32,
    paths: Option<Vec<Vec<u8>>>,
    dropped: bool,
    fetch_requested: bool,
}

static DRAGS: LazyLock<Mutex<HashMap<DataTransferId, DragState>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));
static DRAG_FETCHES: LazyLock<Mutex<HashMap<AsyncRequestSerial, DataTransferId>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

fn drags_guard() -> std::sync::MutexGuard<'static, HashMap<DataTransferId, DragState>> {
    DRAGS.lock().unwrap_or_else(|e| e.into_inner())
}

fn drag_fetches_guard(
) -> std::sync::MutexGuard<'static, HashMap<AsyncRequestSerial, DataTransferId>> {
    DRAG_FETCHES.lock().unwrap_or_else(|e| e.into_inner())
}

fn remove_drag(id: DataTransferId) {
    drags_guard().remove(&id);
    drag_fetches_guard().retain(|_, drag_id| *drag_id != id);
}

/// Accept URI-list drops and start fetching their payload. Safe to call from
/// both DragEntered and DragDropped — the fetch is only started once.
fn accept_file_drag(el: &dyn winit::event_loop::ActiveEventLoop, id: DataTransferId, wid: u32) {
    let Ok(transfer) = el.data_transfer(id) else {
        return;
    };
    if !transfer.has_type(&TypeHint::UriList) {
        let _ = el.set_valid_dnd_actions(id, &[]);
        return;
    }

    let should_fetch = {
        let mut drags = drags_guard();
        let state = drags.entry(id).or_insert(DragState {
            wid,
            paths: None,
            dropped: false,
            fetch_requested: false,
        });
        state.wid = wid;
        !state.fetch_requested
    };

    // DownDraft copies dropped files into the guest/app destination. Do not
    // accept Move: the source application is entitled to delete the original
    // after a move, while our consumer only ever copies it.
    if el.set_valid_dnd_actions(id, &[DndAction::Copy]).is_err() {
        return;
    }
    if !should_fetch {
        return;
    }
    if let Ok(serial) = el.fetch_data_transfer(id, &TypeHint::UriList) {
        drag_fetches_guard().insert(serial, id);
        if let Some(state) = drags_guard().get_mut(&id) {
            state.fetch_requested = true;
        }
    }
}

/// Emit queued paths for a completed drop. Called when the data arrives after
/// DragDropped, or immediately from DragDropped when the data was preloaded.
fn emit_drop_paths(wid: u32, paths: Vec<Vec<u8>>) {
    for path in paths {
        push(wid, Ev::Drop(path));
    }
}

fn complete_drag_if_ready(id: DataTransferId) {
    let ready = {
        let mut drags = drags_guard();
        if drags
            .get(&id)
            .is_some_and(|state| state.dropped && state.paths.is_some())
        {
            drags.remove(&id)
        } else {
            None
        }
    };
    if let Some(state) = ready {
        drag_fetches_guard().retain(|_, drag_id| *drag_id != id);
        if let Some(paths) = state.paths {
            emit_drop_paths(state.wid, paths);
        }
    }
}

fn handle_drag_data_received(
    serial: AsyncRequestSerial,
    value: &dyn winit::data_transfer::TypedData,
) {
    let Some(id) = drag_fetches_guard().remove(&serial) else {
        // X11 note in winit's API: some backends can broadcast a transfer to
        // every interested window. Serials are globally unique, so consuming
        // the first copy is the required deduplication.
        return;
    };
    match uri_list_path_bytes(value) {
        Ok(paths) => {
            if paths.is_empty() {
                remove_drag(id);
                return;
            }
            {
                let mut drags = drags_guard();
                let Some(state) = drags.get_mut(&id) else {
                    return;
                };
                state.paths = Some(paths);
            }
            complete_drag_if_ready(id);
        }
        Err(err) if err.kind() == std::io::ErrorKind::WouldBlock => {
            // The TypedData contract allows incremental backends to report
            // WouldBlock and make more bytes available on a later
            // DataTransferReceived for the same serial. Keep the serial
            // mapped unless the drag itself has already gone away.
            if drags_guard().contains_key(&id) {
                drag_fetches_guard().insert(serial, id);
            }
        }
        Err(err) => {
            downdraft_native_log::dd_log!(warn, "window", "drop uri-list decode failed: {err}");
            remove_drag(id);
        }
    }
}

/// Decode a text/uri-list transfer into exact host path bytes. Parse the URIs
/// here rather than using TypedData::try_as_file_paths so malformed/non-file
/// entries and RFC comments cannot discard the valid files around them (and
/// so X11/Wayland backend line-splitting differences stay contained here).
fn uri_list_path_bytes(
    value: &dyn winit::data_transfer::TypedData,
) -> std::io::Result<Vec<Vec<u8>>> {
    let uris = value.try_as_uris()?;
    let mut paths = Vec::new();
    let mut rejected = 0usize;
    for uri in uris {
        if uri.is_empty() || uri.starts_with('#') {
            continue;
        }
        let path = url::Url::parse(&uri)
            .ok()
            .and_then(|url| url.to_file_path().ok());
        if let Some(path) = path {
            paths.push(os_path_wire_bytes(&path));
        } else {
            rejected += 1;
        }
    }
    if rejected != 0 {
        downdraft_native_log::dd_log!(
            warn,
            "window",
            "ignored {rejected} non-local/invalid uri(s) in drop"
        );
    }
    if paths.is_empty() {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            "uri-list contains no local file paths",
        ));
    }
    Ok(paths)
}

pub fn translate_window_event(
    ctx: &mut Ctx,
    id: WindowId,
    ev: WindowEvent,
    el: &dyn winit::event_loop::ActiveEventLoop,
) {
    let wid = ctx.ids.get(&id).copied().unwrap_or(0);
    match ev {
        WindowEvent::CloseRequested => {
            // Armed intercept: stay mapped and hand JS the decision — the
            // app vetoes (unsaved-changes prompt) or closes itself. The
            // unarmed path keeps the old contract: unmap NOW — after the
            // quit event reaches it, JS runs seconds of teardown (close
            // listeners, surface/device release, worker stops) before
            // dd_window_destroy drops the window. The wgpu surface holds
            // its own Arc<Window>, so the Arc can't be dropped here —
            // hiding reads as an instant close while the process finishes
            // terminating behind it. Secondary windows surface a routed
            // WindowClose instead of a process Quit.
            if ctx.input.get(&id).is_some_and(|st| st.close_intercept) {
                push(wid, Ev::CloseRequest);
            } else {
                // Push BEFORE hiding: the quit signal is what tears the
                // process down, and any panic in set_visible (winit unwraps
                // X11 errors — a window that died between the WM message
                // and this handler) would otherwise strand it. The queued
                // event drains on the next pump pass either way.
                if wid == 0 {
                    push(0, Ev::Quit);
                } else {
                    push(wid, Ev::WindowClose);
                }
                if let Some(w) = window_by_id(ctx, id) {
                    let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                        w.set_visible(false)
                    }));
                }
            }
        }

        // The OS tore the window down without asking (WM kill, XDestroyWindow,
        // a crashed compositor) — no CloseRequested round-trip arrives. Same
        // contract as an unarmed close minus the hide (the window is already
        // gone): the primary quits, secondaries close. Without this the
        // process outlives its window forever — the JS frame loop free-runs
        // against a dead surface and leaks unboundedly. Skip windows whose
        // slot was already torn down (dd_window_destroy drops them itself —
        // a Quit pushed after that starves behind the no_window gate by
        // design, and a duplicate quit is just noise).
        WindowEvent::Destroyed => {
            let live = if wid == 0 {
                ctx.window.as_ref().is_some_and(|w| w.id() == id)
            } else {
                ctx.extras.contains_key(&wid)
            };
            if live {
                if wid == 0 {
                    push(0, Ev::Quit);
                } else {
                    push(wid, Ev::WindowClose);
                }
            }
        }

        // Fully occluded/revealed — delivered by Wayland/macOS/Android
        // backends; damage-gated renderers park the frame loop on it.
        WindowEvent::Occluded(occluded) => {
            push(wid, Ev::Occluded(occluded));
        }

        WindowEvent::ThemeChanged(theme) => {
            let code = match theme {
                winit::window::Theme::Light => 1,
                winit::window::Theme::Dark => 2,
            };
            push(wid, Ev::ThemeChanged(code));
        }

        WindowEvent::SurfaceResized(size) => {
            // Minimization/output-teardown transients can report 0×0. That is
            // occlusion state, not a real drawable extent: forwarding it lets
            // the coalescer clobber a legitimate resize and wedges surfaces at
            // 1×1. The next non-zero resize (or extent reconcile) is the only
            // useful signal.
            if size.width > 0 && size.height > 0 {
                push(
                    wid,
                    Ev::Resize {
                        w: size.width as i32,
                        h: size.height as i32,
                    },
                );
            }
        }

        WindowEvent::Moved(pos) => {
            push(wid, Ev::Moved { x: pos.x, y: pos.y });
        }

        // DPI scale change — OS scaling change or drag to a differently-
        // scaled monitor. Keep the window's physical size pinned: winit's
        // default inner-size adjustment is asynchronous on X11, so monitor
        // teardown can cascade stale scale conversions into a collapsing
        // resize loop. DownDraft sizes surfaces in physical pixels and
        // recomputes CSS dimensions from the new scale instead.
        WindowEvent::ScaleFactorChanged {
            scale_factor,
            mut surface_size_writer,
        } => {
            if let Some(w) = window_by_id(ctx, id) {
                let _ = surface_size_writer.request_surface_size(w.surface_size());
            }
            push(
                wid,
                Ev::ScaleChanged {
                    scale: scale_factor,
                },
            );
        }

        WindowEvent::Focused(gained) => {
            if !gained {
                // Drop the cursor grab on focus loss — alt-tab is the user's
                // escape hatch and a captured pointer on an unfocused window
                // traps the cursor with no recourse (XGrabPointer survives
                // the focus switch). The JS side mirrors this through
                // exitPointerLock; releasing here guarantees the OS grab dies
                // even if the JS pump is stalled.
                if ctx.input.get(&id).is_some_and(|st| st.grabbed) {
                    if let Some(w) = window_by_id(ctx, id) {
                        let _ = w.set_cursor_grab(CursorGrabMode::None);
                        w.set_cursor_visible(true);
                    }
                    ctx.input.entry(id).or_default().grabbed = false;
                }
                // Latched input state can't be trusted across a focus
                // transition (alt-tab mid-press/mid-drag leaves phantom
                // buttons and the alt modifier stuck) — real state rebuilds
                // from fresh events on refocus.
                ctx.input.entry(id).or_default().buttons = 0;
                ctx.mods = 0;
            }
            push(wid, Ev::Focused { gained });
        }

        WindowEvent::ModifiersChanged(m) => {
            let s = m.state();
            ctx.mods = (if s.shift_key() { KMOD_SHIFT } else { 0 })
                | (if s.control_key() { KMOD_CTRL } else { 0 })
                | (if s.alt_key() { KMOD_ALT } else { 0 })
                | (if s.meta_key() { KMOD_GUI } else { 0 });
        }

        WindowEvent::KeyboardInput { event, .. } => {
            let down = event.state == ElementState::Pressed;
            let keycode = super::keys::wire_keycode(&event);
            push(
                wid,
                Ev::Key {
                    down,
                    keycode,
                    logical: super::keys::logical_char_codepoint(&event),
                    mods: ctx.mods,
                    repeat: if event.repeat { 1 } else { 0 },
                },
            );
            // wire semantics deliver TEXTINPUT after KEYDOWN for printable keys when
            // text input is active. When IME is allowed winit routes text
            // through Ime::Commit instead and event.text is None — no dupes.
            if down && ctx.input.get(&id).is_some_and(|st| st.text_input) {
                if let Some(text) = event.text.as_ref() {
                    // Suppress command chords: winit can report the unmodified
                    // char (Ctrl+A → "a") as key text on X11, which a text
                    // consumer would insert over the selection the chord just
                    // made. GUI/CTRL chords are shortcuts, never text. ALT is
                    // left open — Ctrl+Alt is AltGr on Windows and Alt chords
                    // produce legitimate characters on several layouts.
                    let chorded = (ctx.mods & KMOD_GUI) != 0
                        || (ctx.mods & KMOD_CTRL) != 0 && (ctx.mods & KMOD_ALT) == 0;
                    if !chorded {
                        if let Some(insertion) = key_insertion_text(text) {
                            push(wid, Ev::Text(insertion));
                        }
                    }
                }
            }
        }

        WindowEvent::Ime(Ime::Preedit(s, cursor)) => {
            if ctx.input.get(&id).is_some_and(|st| st.text_input) {
                push(wid, Ev::ImePreedit { text: s, cursor });
            }
        }

        WindowEvent::Ime(Ime::Commit(s)) => {
            if ctx.input.get(&id).is_some_and(|st| st.text_input) {
                push(wid, Ev::Text(s));
            }
        }

        WindowEvent::Ime(Ime::Disabled) => {
            if ctx.input.get(&id).is_some_and(|st| st.text_input) {
                // Some platforms do not emit a final empty Preedit when IME is
                // turned off; synthesize the clear so consumers never retain
                // stale marked text.
                push(
                    wid,
                    Ev::ImePreedit {
                        text: String::new(),
                        cursor: None,
                    },
                );
            }
        }

        WindowEvent::Ime(Ime::Enabled | Ime::DeleteSurrounding { .. }) => {}

        WindowEvent::PointerMoved {
            position, source, ..
        } => {
            if let PointerSource::Touch { finger_id, .. } = source {
                let st = ctx.input.entry(id).or_default();
                if st.touches.contains(&finger_id.into_raw()) {
                    push(
                        wid,
                        Ev::Touch {
                            phase: 1,
                            id: finger_id.into_raw() as i32,
                            x: position.x.round() as i32,
                            y: position.y.round() as i32,
                        },
                    );
                }
            } else {
                let st = ctx.input.entry(id).or_default();
                if st.grabbed {
                    return; // grabbed motion arrives via DeviceEvent::PointerMotion
                }
                let (lx, ly) = st.cursor;
                let x = position.x.round() as i32;
                let y = position.y.round() as i32;
                let xrel = (position.x - lx).round() as i32;
                let yrel = (position.y - ly).round() as i32;
                st.cursor = (position.x, position.y);
                push(
                    wid,
                    Ev::MouseMove {
                        x,
                        y,
                        xrel,
                        yrel,
                        buttons: st.buttons as i32,
                        mods: ctx.mods,
                    },
                );
            }
        }

        WindowEvent::PointerButton {
            state,
            position,
            button,
            ..
        } => match button {
            ButtonSource::Mouse(mouse) => {
                translate_mouse_button(ctx, id, wid, state, mouse, position)
            }
            ButtonSource::TabletTool { button, .. } => {
                if let Some(mouse) = Option::<MouseButton>::from(button) {
                    translate_mouse_button(ctx, id, wid, state, mouse, position)
                }
            }
            ButtonSource::Touch { finger_id, .. } => {
                let st = ctx.input.entry(id).or_default();
                let raw = finger_id.into_raw();
                match state {
                    ElementState::Pressed => {
                        if st.touches.insert(raw) {
                            push(
                                wid,
                                Ev::Touch {
                                    phase: 0,
                                    id: raw as i32,
                                    x: position.x.round() as i32,
                                    y: position.y.round() as i32,
                                },
                            );
                        }
                    }
                    ElementState::Released => {
                        if st.touches.remove(&raw) {
                            push(
                                wid,
                                Ev::Touch {
                                    phase: 2,
                                    id: raw as i32,
                                    x: position.x.round() as i32,
                                    y: position.y.round() as i32,
                                },
                            );
                        }
                    }
                }
            }
            _ => {}
        },

        WindowEvent::PointerLeft {
            kind: PointerKind::Touch(finger_id),
            position,
            ..
        } => {
            let st = ctx.input.entry(id).or_default();
            let raw = finger_id.into_raw();
            if st.touches.remove(&raw) {
                let (x, y) = position
                    .map(|p| (p.x.round() as i32, p.y.round() as i32))
                    .unwrap_or((st.cursor.0.round() as i32, st.cursor.1.round() as i32));
                push(
                    wid,
                    Ev::Touch {
                        phase: 3,
                        id: raw as i32,
                        x,
                        y,
                    },
                );
            }
        }

        WindowEvent::MouseWheel { delta, .. } => {
            let (dx, dy) = match delta {
                MouseScrollDelta::LineDelta(x, y) => (x, y),
                MouseScrollDelta::PixelDelta(p) => {
                    (p.x as f32 / PIXELS_PER_LINE, p.y as f32 / PIXELS_PER_LINE)
                }
                _ => (0.0, 0.0),
            };
            let (cx, cy) = ctx.input.entry(id).or_default().cursor;
            push(
                wid,
                Ev::Wheel {
                    dx,
                    dy,
                    mods: ctx.mods,
                    mx: cx.round() as i32,
                    my: cy.round() as i32,
                },
            );
        }

        WindowEvent::DragEntered { id: drag_id, .. } => {
            accept_file_drag(el, drag_id, wid);
        }

        WindowEvent::DragDropped { id: drag_id, .. } => {
            // A very fast drop can outrun the DragEntered-side prefetch. Try
            // once more here, then mark the transfer complete; the later
            // DataTransferReceived emits the file events.
            accept_file_drag(el, drag_id, wid);
            {
                let mut drags = drags_guard();
                if let Some(state) = drags.get_mut(&drag_id) {
                    state.wid = wid;
                    state.dropped = true;
                }
            }
            complete_drag_if_ready(drag_id);
            // A fetch can be refused permanently (unsupported backend, dead
            // source, expired transfer). Once the drop itself has arrived
            // there is no later event that can retry it — retire the state
            // instead of leaking one map entry per failed drag.
            if drags_guard().get(&drag_id).is_some_and(|state| {
                state.dropped && !state.fetch_requested && state.paths.is_none()
            }) {
                downdraft_native_log::dd_log!(
                    warn,
                    "window",
                    "drop data fetch was refused; discarding drop"
                );
                remove_drag(drag_id);
            }
        }

        WindowEvent::DragLeft { id: drag_id } => {
            remove_drag(drag_id);
        }

        WindowEvent::DataTransferReceived { serial, value, .. } => {
            handle_drag_data_received(serial, value.as_ref());
        }

        _ => {}
    }
}

/// Host path bytes for the drop side-channel. Unix filenames are arbitrary
/// non-NUL bytes and must round-trip exactly; other platforms expose paths as
/// Unicode, so UTF-8 is already the exact interchange representation there.
#[cfg(unix)]
fn os_path_wire_bytes(path: &std::path::Path) -> Vec<u8> {
    use std::os::unix::ffi::OsStrExt;
    path.as_os_str().as_bytes().to_vec()
}

#[cfg(not(unix))]
fn os_path_wire_bytes(path: &std::path::Path) -> Vec<u8> {
    path.to_string_lossy().into_owned().into_bytes()
}

/// Shared mouse/tablet button translation for the unified PointerButton event.
fn translate_mouse_button(
    ctx: &mut Ctx,
    id: WindowId,
    wid: u32,
    state: ElementState,
    button: MouseButton,
    position: PhysicalPosition<f64>,
) {
    let st = ctx.input.entry(id).or_default();
    st.cursor = (position.x, position.y);
    let idx = wire_button(button);
    if idx > 0 && idx <= 31 {
        let bit = 1u32 << (idx - 1);
        match state {
            ElementState::Pressed => st.buttons |= bit,
            ElementState::Released => st.buttons &= !bit,
        }
    }
    push(
        wid,
        Ev::MouseBtn {
            down: state == ElementState::Pressed,
            x: position.x.round() as i32,
            y: position.y.round() as i32,
            button: idx,
            buttons: st.buttons as i32,
            mods: ctx.mods,
        },
    );
}

/// Raw device motion — only surfaced while the cursor is grabbed, matching
/// Wire relative-mouse-mode semantics (xrel/yrel only; x/y stay put).
pub fn translate_device_event(ctx: &mut Ctx, ev: DeviceEvent) {
    if let DeviceEvent::PointerMotion { delta } = ev {
        // Relative motion belongs to whichever window owns the pointer grab
        // (only the primary grabs today, but the lookup is handle-agnostic).
        let Some((wid, st)) = ctx
            .input
            .iter_mut()
            .find(|(_, s)| s.grabbed)
            .map(|(id, st)| (ctx.ids.get(id).copied().unwrap_or(0), st))
        else {
            return;
        };
        let (cx, cy) = st.cursor;
        push(
            wid,
            Ev::MouseMove {
                x: cx.round() as i32,
                y: cy.round() as i32,
                xrel: delta.0.round() as i32,
                yrel: delta.1.round() as i32,
                buttons: st.buttons as i32,
                mods: ctx.mods,
            },
        );
    }
}

/// winit MouseButton → wire button number (1=left, 2=middle, 3=right,
/// 4=X1/back, 5=X2/forward).
fn wire_button(b: MouseButton) -> i32 {
    match b {
        // Preserve the established wire order (middle before right); the
        // remaining numbered buttons map naturally to 6..=32.
        MouseButton::Left => 1,
        MouseButton::Middle => 2,
        MouseButton::Right => 3,
        MouseButton::Back => 4,
        MouseButton::Forward => 5,
        other => other as i32 + 1,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;

    // The payload store is process-global; serialize these tests so one
    // cannot consume another's fixture if the harness chooses threads.
    static TEST_LOCK: Mutex<()> = Mutex::new(());

    fn write_drop(wid: u32, path: &str) -> (i32, [u8; 64]) {
        let mut buf = [0xaa_u8; 64];
        let ty = write(
            wid,
            Ev::Drop(path.as_bytes().to_vec()),
            buf.as_mut_ptr() as *mut c_void,
        );
        assert_eq!(ty, DROP_FILE);
        (ty, buf)
    }

    fn slot(buf: &[u8; 64], idx: usize) -> i32 {
        i32::from_ne_bytes(buf[idx * 4..idx * 4 + 4].try_into().unwrap())
    }

    #[test]
    fn key_insertion_text_drops_editor_control_characters() {
        assert_eq!(key_insertion_text(""), None);
        assert_eq!(key_insertion_text("\u{8}"), None);
        assert_eq!(key_insertion_text("\u{7f}"), None);
        assert_eq!(key_insertion_text("x"), Some("x".to_string()));
        assert_eq!(key_insertion_text("héllo"), Some("héllo".to_string()));
        assert_eq!(key_insertion_text("a\u{8}b"), Some("ab".to_string()));
    }

    #[test]
    fn drop_write_preserves_window_slot_and_writes_bounded_preview() {
        let _g = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        clear();
        let long_ascii = format!("/tmp/{}", "a".repeat(240));
        let (_ty, buf) = write_drop(7, &long_ascii);
        assert_eq!(
            slot(&buf, 15),
            7,
            "wid routing slot must survive long paths"
        );
        assert!(slot(&buf, 14) > 0, "slot14 carries the payload id");
        assert_eq!(buf[55], 0, "legacy preview terminates before the wid bytes");
    }

    #[test]
    fn drop_payload_pull_roundtrips_long_unicode_path_once() {
        let _g = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        clear();
        let path = format!("/tmp/{}/héllo--🙂.txt", "very-long-directory-".repeat(12));
        let (_ty, buf) = write_drop(0, &path);
        let id = slot(&buf, 14);

        let needed = dd_window_drop_path(id, ptr::null_mut(), 0);
        assert_eq!(needed as usize, path.len() + 1);

        let mut out = vec![0xff_u8; needed as usize];
        let copied = dd_window_drop_path(id, out.as_mut_ptr() as *mut c_char, out.len() as u32);
        assert_eq!(copied, needed);
        assert_eq!(&out[..path.len()], path.as_bytes());
        assert_eq!(out[path.len()], 0);
        assert_eq!(
            dd_window_drop_path(id, ptr::null_mut(), 0),
            0,
            "copying pull consumes"
        );
    }

    #[test]
    fn text_payload_roundtrips_long_commit_once() {
        let _g = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        clear();
        let text = format!("commit-{}", "🙂".repeat(40));
        let mut buf = [0xaa_u8; 64];
        let ty = write(3, Ev::Text(text.clone()), buf.as_mut_ptr() as *mut c_void);
        assert_eq!(ty, TEXT_INPUT);
        assert_eq!(slot(&buf, 15), 3);
        let id = slot(&buf, 14);
        assert!(id > 0);

        let needed = dd_window_text_payload(id, ptr::null_mut(), 0);
        assert_eq!(needed as usize, text.len() + 1);
        let mut out = vec![0xff_u8; needed as usize];
        let copied = dd_window_text_payload(id, out.as_mut_ptr() as *mut c_char, out.len() as u32);
        assert_eq!(copied, needed);
        assert_eq!(&out[..text.len()], text.as_bytes());
        assert_eq!(dd_window_text_payload(id, ptr::null_mut(), 0), 0);
    }

    #[test]
    fn ime_preedit_wire_carries_cursor_and_exact_long_payload() {
        let _g = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        clear();
        let text = format!("{}", "".repeat(80));
        let mut buf = [0xaa_u8; 64];
        let ty = write(
            0,
            Ev::ImePreedit {
                text: text.clone(),
                cursor: Some((3, 9)),
            },
            buf.as_mut_ptr() as *mut c_void,
        );
        assert_eq!(ty, IME_PREEDIT);
        assert_eq!(slot(&buf, 0), 3);
        assert_eq!(slot(&buf, 1), 9);
        let id = slot(&buf, 14);
        assert!(id > 0);
        let needed = dd_window_text_payload(id, ptr::null_mut(), 0);
        let mut out = vec![0_u8; needed as usize];
        assert_eq!(
            dd_window_text_payload(id, out.as_mut_ptr() as *mut c_char, out.len() as u32),
            needed
        );
        assert_eq!(&out[..text.len()], text.as_bytes());
    }

    #[test]
    fn legacy_preview_truncates_on_utf8_boundary() {
        let _g = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        clear();
        // Put a multi-byte codepoint across the 55-byte preview boundary.
        let mut path = "a".repeat(54);
        path.push('🙂'); // bytes 54..58 — must not be split at byte 55
        path.push_str(&"tail".repeat(30));
        let (_ty, buf) = write_drop(0, &path);
        let end = buf.iter().position(|b| *b == 0).unwrap();
        let preview = std::str::from_utf8(&buf[..end]).expect("preview remains valid utf8");
        assert_eq!(preview, "a".repeat(54));
        assert!(end <= DROP_INLINE_MAX);
    }

    #[test]
    fn non_utf8_unix_path_bytes_roundtrip_exactly() {
        let _g = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        clear();
        let bytes = b"/tmp/\xff-report.bin".to_vec();
        let mut buf = [0xaa_u8; 64];
        assert_eq!(
            write(0, Ev::Drop(bytes.clone()), buf.as_mut_ptr() as *mut c_void),
            DROP_FILE
        );
        let id = slot(&buf, 14);
        let needed = dd_window_drop_path(id, ptr::null_mut(), 0);
        assert_eq!(needed as usize, bytes.len() + 1);
        let mut out = vec![0_u8; needed as usize];
        dd_window_drop_path(id, out.as_mut_ptr() as *mut c_char, out.len() as u32);
        assert_eq!(&out[..bytes.len()], &bytes[..]);
    }

    #[test]
    fn small_copy_is_nul_terminated_and_reports_full_need() {
        let _g = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        clear();
        let path = "/tmp/abcdefghi";
        let (_ty, buf) = write_drop(0, path);
        let id = slot(&buf, 14);
        let mut out = [0_u8; 4];
        let needed = dd_window_drop_path(id, out.as_mut_ptr() as *mut c_char, out.len() as u32);
        assert_eq!(needed as usize, path.len() + 1);
        assert_eq!(&out, b"/tm\0");
        assert_eq!(dd_window_drop_path(id, ptr::null_mut(), 0), 0);
    }

    #[derive(Debug)]
    struct UriListType;

    impl winit::data_transfer::TransferType for UriListType {
        fn hint(&self) -> Option<TypeHint> {
            Some(TypeHint::UriList)
        }

        fn matches(&self, other: &dyn winit::data_transfer::TransferType) -> bool {
            other.hint() == Some(TypeHint::UriList)
        }
    }

    #[derive(Debug)]
    struct MockUriData {
        type_: UriListType,
        result: Result<Vec<String>, std::io::ErrorKind>,
    }

    impl winit::data_transfer::TypedData for MockUriData {
        fn type_(&self) -> &dyn winit::data_transfer::TransferType {
            &self.type_
        }

        fn try_read(&self) -> Option<Box<dyn std::io::BufRead>> {
            None
        }

        fn try_as_uris(&self) -> std::io::Result<Vec<String>> {
            match &self.result {
                Ok(uris) => Ok(uris.clone()),
                Err(kind) => Err(std::io::Error::new(*kind, "mock transfer")),
            }
        }

        fn try_as_string(&self) -> std::io::Result<String> {
            Ok(String::new())
        }
    }

    fn reset_drag_test_state() {
        clear();
        drags_guard().clear();
        drag_fetches_guard().clear();
    }

    fn mock_uris(uris: &[&str]) -> MockUriData {
        MockUriData {
            type_: UriListType,
            result: Ok(uris.iter().map(|s| (*s).to_owned()).collect()),
        }
    }

    fn insert_drag(id: DataTransferId, serial: AsyncRequestSerial, wid: u32, dropped: bool) {
        drags_guard().insert(
            id,
            DragState {
                wid,
                paths: None,
                dropped,
                fetch_requested: true,
            },
        );
        drag_fetches_guard().insert(serial, id);
    }

    fn take_drops() -> Vec<(u32, Vec<u8>)> {
        let mut out = Vec::new();
        while let Some((wid, ev)) = take() {
            match ev {
                Ev::Drop(path) => out.push((wid, path)),
                other => panic!(
                    "unexpected queued event while draining drops: {}",
                    write(wid, other, ptr::null_mut())
                ),
            }
        }
        out
    }

    #[test]
    fn drop_before_data_expands_valid_uris_in_order_once() {
        let _g = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        reset_drag_test_state();
        let id = DataTransferId::from_raw(10_001);
        let serial = AsyncRequestSerial::get();
        insert_drag(id, serial, 9, true);

        handle_drag_data_received(
            serial,
            &mock_uris(&[
                "# an rfc comment that must not poison the list",
                "file:///tmp/first%20file.txt",
                "https://example.invalid/not-local",
                "file:///tmp/unicode-%CE%B1%CE%B2.txt",
            ]),
        );
        let drops = take_drops();
        assert_eq!(drops.len(), 2);
        assert_eq!(drops[0].0, 9);
        assert_eq!(drops[0].1, b"/tmp/first file.txt");
        assert_eq!(drops[1].1, "/tmp/unicode-αβ.txt".as_bytes());

        // X11 can deliver a broadcast duplicate for the same serial. It is
        // consumed above and must not duplicate the emitted files.
        handle_drag_data_received(serial, &mock_uris(&["file:///tmp/first%20file.txt"]));
        assert!(take_drops().is_empty());
        assert!(drags_guard().is_empty());
    }

    #[test]
    fn data_before_drop_waits_for_drop_completion() {
        let _g = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        reset_drag_test_state();
        let id = DataTransferId::from_raw(10_002);
        let serial = AsyncRequestSerial::get();
        insert_drag(id, serial, 4, false);

        handle_drag_data_received(serial, &mock_uris(&["file:///tmp/preloaded.txt"]));
        assert!(take_drops().is_empty(), "data alone is not a drop");
        drags_guard().get_mut(&id).unwrap().dropped = true;
        complete_drag_if_ready(id);
        let drops = take_drops();
        assert_eq!(drops, vec![(4, b"/tmp/preloaded.txt".to_vec())]);
    }

    #[test]
    fn wouldblock_keeps_serial_pending_for_later_transfer_data() {
        let _g = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        reset_drag_test_state();
        let id = DataTransferId::from_raw(10_003);
        let serial = AsyncRequestSerial::get();
        insert_drag(id, serial, 2, true);

        handle_drag_data_received(
            serial,
            &MockUriData {
                type_: UriListType,
                result: Err(std::io::ErrorKind::WouldBlock),
            },
        );
        assert!(take_drops().is_empty());
        assert!(drag_fetches_guard().contains_key(&serial));

        handle_drag_data_received(serial, &mock_uris(&["file:///tmp/later.txt"]));
        assert_eq!(take_drops(), vec![(2, b"/tmp/later.txt".to_vec())]);
    }

    #[cfg(unix)]
    #[test]
    fn percent_encoded_non_utf8_unix_path_roundtrips_as_bytes() {
        let _g = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        reset_drag_test_state();
        let id = DataTransferId::from_raw(10_004);
        let serial = AsyncRequestSerial::get();
        insert_drag(id, serial, 3, true);

        handle_drag_data_received(serial, &mock_uris(&["file:///tmp/%FF-report.bin"]));
        assert_eq!(take_drops(), vec![(3, b"/tmp/\xff-report.bin".to_vec())]);
    }
}
