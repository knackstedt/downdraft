//! Native diagnostic queue.
//!
//! Every Downdraft cdylib statically links this small crate and re-exports
//! [`next`] as `dd_native_log_next`. Runtime diagnostics are queued here
//! instead of written to stdout/stderr; the JS side drains the queue and
//! emits each entry through `createLogger()`, so terminal output keeps one
//! format and one severity filter regardless of which native thread produced
//! it.
//!
//! Each cdylib gets its own copy of the queue (static linking is deliberate —
//! the optional companion libraries cannot depend on libdowndraft_platform
//! being loaded). The JS pump is likewise per-library.

#![deny(clippy::print_stdout, clippy::print_stderr)]
use std::collections::VecDeque;
use std::fmt::Arguments;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{LazyLock, Mutex, MutexGuard};

/// Numeric levels on the wire. Keep in sync with LEVEL_NAMES in
/// packages/platform-native/src/ffi/native-log.ts.
#[derive(Clone, Copy, Debug)]
pub enum Level {
    Trace = 0,
    Debug = 1,
    Info = 2,
    Warn = 3,
    Error = 4,
    Fatal = 5,
}

struct Entry {
    level: Level,
    module: String,
    message: String,
}

/// Encoded entries are `level\tmodule\tmessage`. The cap keeps a noisy native
/// path from growing unbounded memory while a host never drains the queue.
pub const MAX_WIRE_BYTES: usize = 8192;
const MAX_ENTRIES: usize = 128;

static QUEUE: LazyLock<Mutex<VecDeque<Entry>>> = LazyLock::new(|| Mutex::new(VecDeque::new()));
static DROPPED: AtomicUsize = AtomicUsize::new(0);

fn lock_queue() -> MutexGuard<'static, VecDeque<Entry>> {
    QUEUE
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// Queue one diagnostic. Formatting happens before the lock so a log message
/// that itself formats a locking type cannot recursively deadlock the queue.
pub fn write(level: Level, module: &str, args: Arguments<'_>) {
    let message = args.to_string();
    let mut entry = Entry {
        level,
        module: module.to_string(),
        message,
    };

    // The JS pump uses a buffer comfortably above MAX_WIRE_BYTES. Truncate at
    // a UTF-8 boundary rather than letting the ABI ever split a scalar.
    let overhead = 2 + entry.module.len() + 1;
    let max_message = MAX_WIRE_BYTES.saturating_sub(overhead);
    if entry.message.len() > max_message {
        let mut end = max_message;
        while end > 0 && !entry.message.is_char_boundary(end) {
            end -= 1;
        }
        entry.message.truncate(end);
    }

    let mut queue = lock_queue();
    let dropped = DROPPED.swap(0, Ordering::Relaxed);
    if dropped > 0 && queue.len() < MAX_ENTRIES {
        queue.push_back(Entry {
            level: Level::Warn,
            module: "native-log".to_string(),
            message: format!(
                "dropped {dropped} native log entries before a consumer drained the queue"
            ),
        });
    }
    if queue.len() >= MAX_ENTRIES {
        queue.pop_front();
        DROPPED.fetch_add(1, Ordering::Relaxed);
    }
    queue.push_back(entry);
}

fn encode(entry: &Entry) -> Vec<u8> {
    format!("{}\t{}\t{}", entry.level as u8, entry.module, entry.message).into_bytes()
}

/// Pop one entry into `out` as NUL-terminated UTF-8.
///
/// Returns the byte count excluding the terminator. Zero means the queue is
/// empty (or the arguments were invalid). When the buffer is too small the
/// entry remains queued and the return value is the required capacity
/// (`encoded_len + 1`), which is always greater than `cap`.
///
/// # Safety
/// `out` must point to at least `cap` writable bytes.
pub unsafe fn next(out: *mut u8, cap: usize) -> usize {
    if out.is_null() || cap == 0 {
        return 0;
    }
    let mut queue = lock_queue();
    let Some(entry) = queue.front() else {
        return 0;
    };
    let encoded = encode(entry);
    let needed = encoded.len() + 1;
    if needed > cap {
        return needed;
    }
    queue.pop_front();
    drop(queue);
    unsafe {
        std::ptr::copy_nonoverlapping(encoded.as_ptr(), out, encoded.len());
        *out.add(encoded.len()) = 0;
    }
    encoded.len()
}

/// Emit a diagnostic through the native queue. The module tag follows the JS
/// logger's lowercase-kebab convention and must not be included in the
/// message itself.
#[macro_export]
macro_rules! dd_log {
    (trace, $module:expr, $($arg:tt)*) => {
        $crate::write($crate::Level::Trace, $module, format_args!($($arg)*))
    };
    (debug, $module:expr, $($arg:tt)*) => {
        $crate::write($crate::Level::Debug, $module, format_args!($($arg)*))
    };
    (info, $module:expr, $($arg:tt)*) => {
        $crate::write($crate::Level::Info, $module, format_args!($($arg)*))
    };
    (warn, $module:expr, $($arg:tt)*) => {
        $crate::write($crate::Level::Warn, $module, format_args!($($arg)*))
    };
    (error, $module:expr, $($arg:tt)*) => {
        $crate::write($crate::Level::Error, $module, format_args!($($arg)*))
    };
    (fatal, $module:expr, $($arg:tt)*) => {
        $crate::write($crate::Level::Fatal, $module, format_args!($($arg)*))
    };
}

/// Re-export the drain ABI from a cdylib. Every cdylib needs this expansion
/// in its own crate root: symbols in an unreferenced rlib are not guaranteed
/// to survive cdylib linking, and each library's queue is intentionally
/// independent.
#[macro_export]
macro_rules! dd_native_log_export {
    () => {
        #[no_mangle]
        pub unsafe extern "C" fn dd_native_log_next(out: *mut u8, cap: usize) -> usize {
            $crate::next(out, cap)
        }
    };
}

#[cfg(test)]
mod tests {
    use super::{next, Level, MAX_WIRE_BYTES};
    use std::ffi::CStr;

    fn pop(buf: &mut [u8]) -> String {
        buf.fill(0);
        let n = unsafe { next(buf.as_mut_ptr(), buf.len()) };
        assert!(n > 0);
        unsafe { CStr::from_ptr(buf.as_ptr().cast()) }
            .to_str()
            .unwrap()
            .to_string()
    }

    #[test]
    fn entries_pop_in_fifo_order_and_small_buffers_do_not_pop() {
        crate::dd_log!(warn, "test", "first {}", 1);
        crate::dd_log!(error, "test", "second");
        let mut buf = vec![0u8; MAX_WIRE_BYTES * 2];
        assert_eq!(
            pop(&mut buf),
            format!("{}\ttest\tfirst 1", Level::Warn as u8)
        );
        assert_eq!(
            pop(&mut buf),
            format!("{}\ttest\tsecond", Level::Error as u8)
        );

        crate::dd_log!(info, "test", "abcdef");
        let mut small = [0u8; 4];
        let needed = unsafe { next(small.as_mut_ptr(), small.len()) };
        assert!(needed > small.len());
        assert_eq!(
            pop(&mut buf),
            format!("{}\ttest\tabcdef", Level::Info as u8)
        );
    }
}
