//! downdraft-accessibility — optional AccessKit platform-adapter cdylib.
//!
//! Linux implementation: accesskit_unix → AT-SPI over the session bus. The
//! serialized TreeUpdate boundary is platform-neutral and is shared with the
//! UIA/NSAccessibility adapters embedded in the core platform crate (they must
//! subclass the window during creation); unsupported platforms return null
//! from dd_accessibility_create rather than failing host startup.
//!
//! Events flow back by polling, not FFI callbacks: accesskit_unix invokes
//! handlers on its own thread, and a small JSON queue keeps the ABI simple and
//! runtime-agnostic across Bun/Node/Deno.

#![deny(clippy::print_stdout, clippy::print_stderr)]
downdraft_native_log::dd_native_log_export!();

use accesskit::{
    ActionHandler, ActionRequest, ActivationHandler, DeactivationHandler, Rect, TreeUpdate,
};
use serde_json::json;
use std::collections::VecDeque;
use std::os::raw::c_int;
use std::sync::{Arc, Mutex};

const ERR_ARGS: c_int = -1;
const ERR_PARSE: c_int = -2;
const ERR_INTERNAL: c_int = -4;

pub const DD_ACCESSIBILITY_ABI_VERSION: u32 = 1;

/// ABI handshake export — this symbol's name must never change.
#[no_mangle]
pub extern "C" fn dd_abi_version() -> u32 {
    DD_ACCESSIBILITY_ABI_VERSION
}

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

struct QueuedActivationHandler {
    queue: Arc<EventQueue>,
}

impl ActivationHandler for QueuedActivationHandler {
    fn request_initial_tree(&mut self) -> Option<TreeUpdate> {
        // The tree is owned by JS/html-ui. AT-SPI activation is asynchronous
        // already, so queue a request and let the host poll + resend the full
        // root tree and every panel subtree. Returning None puts the adapter
        // into Pending; the first post-activation update initializes it.
        self.queue
            .push(json!({ "type": "initialTreeRequested" }).to_string());
        None
    }
}

struct QueuedActionHandler {
    queue: Arc<EventQueue>,
}

impl ActionHandler for QueuedActionHandler {
    fn do_action(&mut self, request: ActionRequest) {
        let mut value = match serde_json::to_value(&request) {
            Ok(v) => v,
            Err(_) => return,
        };
        if let Some(obj) = value.as_object_mut() {
            obj.insert("type".into(), json!("action"));
        }
        self.queue.push(value.to_string());
    }
}

struct QueuedDeactivationHandler {
    queue: Arc<EventQueue>,
}

impl DeactivationHandler for QueuedDeactivationHandler {
    fn deactivate_accessibility(&mut self) {
        self.queue
            .push(json!({ "type": "accessibilityDeactivated" }).to_string());
    }
}

#[cfg(target_os = "linux")]
type PlatformAdapter = accesskit_unix::Adapter;

pub struct A11yAdapter {
    #[cfg(target_os = "linux")]
    adapter: PlatformAdapter,
    queue: Arc<EventQueue>,
    out_buf: Vec<u8>,
}

#[cfg(target_os = "linux")]
fn create_adapter() -> Option<Box<A11yAdapter>> {
    let queue = Arc::new(EventQueue::default());
    let adapter = accesskit_unix::Adapter::new(
        QueuedActivationHandler {
            queue: Arc::clone(&queue),
        },
        QueuedActionHandler {
            queue: Arc::clone(&queue),
        },
        QueuedDeactivationHandler {
            queue: Arc::clone(&queue),
        },
    );
    Some(Box::new(A11yAdapter {
        adapter,
        queue,
        out_buf: Vec::new(),
    }))
}

#[cfg(not(target_os = "linux"))]
fn create_adapter() -> Option<Box<A11yAdapter>> {
    None
}

/// Create a platform accessibility adapter, or null when unsupported on this
/// platform/backend. Linux creation itself is lazy: accesskit_unix activates
/// only when the session AT-SPI bus is enabled.
#[no_mangle]
pub extern "C" fn dd_accessibility_create() -> *mut A11yAdapter {
    ffi(std::ptr::null_mut(), || {
        create_adapter()
            .map(Box::into_raw)
            .unwrap_or(std::ptr::null_mut())
    })
}

/// 1 when this build has a platform backend (currently Linux/AT-SPI), else 0.
/// A nonzero value does not promise an enabled screen reader — activation is
/// reported through initialTreeRequested/accessibilityDeactivated events.
#[no_mangle]
pub extern "C" fn dd_accessibility_backend_available() -> c_int {
    #[cfg(target_os = "linux")]
    {
        1
    }
    #[cfg(not(target_os = "linux"))]
    {
        0
    }
}

/// Apply one serialized accesskit::TreeUpdate. `json_ptr/json_len` are UTF-8
/// bytes owned by the caller; they are copied/parsed synchronously. Returns 0
/// on valid input, ERR_ARGS for invalid pointers/UTF-8, ERR_PARSE for a JSON
/// document that is not a valid TreeUpdate. Inactive adapters still validate
/// input and drop the update, matching AccessKit's lazy-activation model.
///
/// # Safety
/// `handle` must be a live adapter from dd_accessibility_create; `json_ptr`
/// must point to `json_len` readable bytes.
#[no_mangle]
pub unsafe extern "C" fn dd_accessibility_update(
    handle: *mut A11yAdapter,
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
        #[cfg(target_os = "linux")]
        unsafe {
            (*handle).adapter.update_if_active(|| update);
        }
        0
    })
}

/// Drain queued adapter events as a JSON array into the adapter-owned output
/// buffer. Null means no events. Read the length with dd_accessibility_events_len.
/// The pointer is valid until the next poll on the same adapter.
///
/// # Safety
/// `handle` must be a live adapter from dd_accessibility_create.
#[no_mangle]
pub unsafe extern "C" fn dd_accessibility_poll_events(handle: *mut A11yAdapter) -> *const u8 {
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
///
/// # Safety
/// `handle` must be a live adapter from dd_accessibility_create.
#[no_mangle]
pub unsafe extern "C" fn dd_accessibility_events_len(handle: *mut A11yAdapter) -> usize {
    ffi(0, || {
        if handle.is_null() {
            return 0;
        }
        unsafe { &*handle }.out_buf.len()
    })
}

/// Update the platform adapter's window-focus state. AT-SPI stores it for
/// initial activation; desktop adapters that need it can consume it later.
///
/// # Safety
/// `handle` must be a live adapter from dd_accessibility_create.
#[no_mangle]
pub unsafe extern "C" fn dd_accessibility_set_window_focus(
    handle: *mut A11yAdapter,
    focused: c_int,
) {
    ffi((), || {
        if handle.is_null() {
            return;
        }
        #[cfg(target_os = "linux")]
        unsafe {
            (*handle).adapter.update_window_focus_state(focused != 0);
        }
    })
}

/// Set outer/inner window bounds in physical px. This matters on X11 and is
/// a no-op-ish bookkeeping update under Wayland. UIA/NSAccessibility consume
/// the same ABI but perform client-to-screen conversion through their native
/// window/view instead.
///
/// # Safety
/// `handle` must be a live adapter from dd_accessibility_create.
#[no_mangle]
pub unsafe extern "C" fn dd_accessibility_set_window_bounds(
    handle: *mut A11yAdapter,
    outer_x0: f64,
    outer_y0: f64,
    outer_x1: f64,
    outer_y1: f64,
    inner_x0: f64,
    inner_y0: f64,
    inner_x1: f64,
    inner_y1: f64,
) {
    ffi((), || {
        if handle.is_null() {
            return;
        }
        let outer = Rect {
            x0: outer_x0,
            y0: outer_y0,
            x1: outer_x1,
            y1: outer_y1,
        };
        let inner = Rect {
            x0: inner_x0,
            y0: inner_y0,
            x1: inner_x1,
            y1: inner_y1,
        };
        #[cfg(target_os = "linux")]
        unsafe {
            (*handle).adapter.set_root_window_bounds(outer, inner);
        }
    })
}

/// Destroy an adapter. The AT-SPI thread is process-wide and stays alive;
/// dropping only unregisters this adapter.
///
/// # Safety
/// `handle` must be a live adapter pointer, or null (no-op). It must not be
/// used after this call.
#[no_mangle]
pub unsafe extern "C" fn dd_accessibility_destroy(handle: *mut A11yAdapter) {
    ffi((), || {
        if handle.is_null() {
            return;
        }
        drop(unsafe { Box::from_raw(handle) });
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn event_queue_serializes_json_array() {
        let q = EventQueue::default();
        q.push("{\"type\":\"one\"}".into());
        q.push("{\"type\":\"two\"}".into());
        let bytes = q.drain_json().unwrap();
        assert_eq!(
            String::from_utf8(bytes).unwrap(),
            "[{\"type\":\"one\"},{\"type\":\"two\"}]"
        );
        assert!(q.drain_json().is_none());
    }

    struct NoopChanges;
    impl accesskit_consumer::TreeChangeHandler for NoopChanges {
        fn node_added(&mut self, _node: &accesskit_consumer::NodeRef) {}
        fn node_updated(
            &mut self,
            _old_node: &accesskit_consumer::NodeRef,
            _new_node: &accesskit_consumer::NodeRef,
        ) {
        }
        fn focus_moved(
            &mut self,
            _old_node: Option<&accesskit_consumer::NodeRef>,
            _new_node: Option<&accesskit_consumer::NodeRef>,
        ) {
        }
        fn node_removed(&mut self, _node: &accesskit_consumer::NodeRef) {}
    }

    /// Mirror of the JSON written by html-ui's TypeScript AccessibilityBridge:
    /// root Window → genericContainer graft with transform/treeId, followed
    /// by the independently rooted document subtree. accesskit_consumer is
    /// strict about graft ordering and property types, so parse success alone
    /// is not enough — feed both updates through the real consumer.
    #[test]
    fn ts_bridge_graft_shape_is_accepted_by_consumer() {
        let root_json = r##"{
          "nodes":[
            [0,{"role":"window","actions":0,"childActions":0,"flags":0,"properties":{"children":[1]}}],
            [1,{"role":"genericContainer","actions":0,"childActions":0,"flags":0,"properties":{
              "treeId":"11111111-1111-4111-8111-111111111111",
              "transform":[2,0,0,2,10,20],
              "bounds":{"x0":0,"y0":0,"x1":100,"y1":80}
            }}]
          ],
          "tree":{"root":0},
          "treeId":"00000000-0000-0000-0000-000000000000",
          "focus":0
        }"##;
        let subtree_json = r##"{
          "nodes":[
            [2,{"role":"document","actions":0,"childActions":0,"flags":0,"properties":{
              "children":[3],
              "bounds":{"x0":0,"y0":0,"x1":100,"y1":80}
            }}],
            [3,{"role":"button","actions":1,"childActions":0,"flags":0,"properties":{
              "label":"Save",
              "bounds":{"x0":8,"y0":8,"x1":88,"y1":32}
            }}]
          ],
          "tree":{"root":2},
          "treeId":"11111111-1111-4111-8111-111111111111",
          "focus":3
        }"##;
        let root: TreeUpdate = serde_json::from_str(root_json).expect("root bridge JSON parses");
        let subtree: TreeUpdate =
            serde_json::from_str(subtree_json).expect("subtree bridge JSON parses");
        let mut tree = accesskit_consumer::Tree::new(root, true);
        tree.update_and_process_changes(subtree, &mut NoopChanges);
        // Only after the subtree exists may the root focus the graft node;
        // the consumer evaluates focus through that chain while processing
        // the transition, so focusing it in the graft-introducing snapshot
        // would panic. html-ui publishes this as a follow-up root update.
        let focus_json = root_json.replace("\"focus\":0", "\"focus\":1");
        let focus_update: TreeUpdate = serde_json::from_str(&focus_json).unwrap();
        tree.update_and_process_changes(focus_update, &mut NoopChanges);

        // Removing the graft from the full root snapshot is also the subtree
        // removal signal; html-ui does not send a separate tombstone update.
        let removal_json = r##"{
          "nodes":[[0,{"role":"window","actions":0,"childActions":0,"flags":0,"properties":{"children":[]}}]],
          "tree":{"root":0},
          "treeId":"00000000-0000-0000-0000-000000000000",
          "focus":0
        }"##;
        let removal: TreeUpdate = serde_json::from_str(removal_json).unwrap();
        tree.update_and_process_changes(removal, &mut NoopChanges);
    }

    #[test]
    fn serialized_action_request_shape_matches_the_ts_router() {
        let request = ActionRequest {
            action: accesskit::Action::SetValue,
            target_tree: accesskit::TreeId::ROOT,
            target_node: accesskit::NodeId(42),
            data: Some(accesskit::ActionData::Value("abc".into())),
        };
        let json = serde_json::to_value(&request).unwrap();
        assert_eq!(json["action"], "setValue");
        assert_eq!(json["targetTree"], "00000000-0000-0000-0000-000000000000");
        assert_eq!(json["targetNode"], 42);
        assert_eq!(json["data"]["value"], "abc");
    }
}
