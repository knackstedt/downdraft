//! Desktop shell integration — taskbar progress and dock badges.
//!
//! Windows taskbar progress is implemented in-process through ITaskbarList3.
//! macOS exposes the process-wide dock badge through NSApplication.dockTile.
//! Linux deliberately returns unsupported here: its best-effort Unity launcher
//! API is DBus-driven and lives in the TypeScript integration layer.

use std::ffi::{c_char, c_int, CStr};

#[cfg(target_os = "windows")]
use super::window_by_handle;

/// Progress states mirrored by the JS API:
/// 0 none, 1 normal, 2 indeterminate, 3 paused, 4 error.
#[cfg(target_os = "windows")]
fn set_progress_windows(handle: u32, state: i32, permille: i32) -> i32 {
    use raw_window_handle::{HasWindowHandle, RawWindowHandle};
    use windows::core::GUID;
    use windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CLSCTX_ALL, COINIT_APARTMENTTHREADED,
    };
    use windows::Win32::UI::Shell::{
        ITaskbarList3, TBPF_ERROR, TBPF_INDETERMINATE, TBPF_NOPROGRESS, TBPF_NORMAL, TBPF_PAUSED,
    };

    let Some(window) = window_by_handle(handle) else {
        return 0;
    };
    let Ok(raw_handle) = window.window_handle() else {
        return 0;
    };
    let RawWindowHandle::Win32(win32) = raw_handle.as_raw() else {
        return 0;
    };
    let hwnd = windows::Win32::Foundation::HWND(win32.hwnd.get() as *mut core::ffi::c_void);
    // 56FDF344-FD6D-11D0-958A-006097C9A090 (CLSID_TaskbarList)
    const CLSID_TASKBARLIST: GUID = GUID::from_u128(0x56fdf344_fd6d_11d0_958a_006097c9a090);

    unsafe {
        // Already-initialized is fine; changed-mode is also nonfatal because
        // the shell object can still usually be created in the process apartment.
        let _ = CoInitializeEx(None, COINIT_APARTMENTTHREADED);
        let taskbar: windows::core::Result<ITaskbarList3> =
            CoCreateInstance(&CLSID_TASKBARLIST, None, CLSCTX_ALL);
        let Ok(taskbar) = taskbar else {
            return -1;
        };
        if taskbar.HrInit().is_err() {
            return -1;
        }
        let flag = match state {
            1 => TBPF_NORMAL,
            2 => TBPF_INDETERMINATE,
            3 => TBPF_PAUSED,
            4 => TBPF_ERROR,
            _ => TBPF_NOPROGRESS,
        };
        if taskbar.SetProgressState(hwnd, flag).is_err() {
            return -1;
        }
        if state == 1 {
            let completed = permille.clamp(0, 1000) as u64;
            if taskbar.SetProgressValue(hwnd, completed, 1000).is_err() {
                return -1;
            }
        }
    }
    1
}

#[cfg(target_os = "macos")]
fn set_badge_macos(text: &str) -> i32 {
    use objc2::MainThreadMarker;
    use objc2_app_kit::NSApplication;
    use objc2_foundation::NSString;

    let Some(mtm) = MainThreadMarker::new() else {
        return -1;
    };
    let app = NSApplication::sharedApplication(mtm);
    let tile = app.dockTile();
    if text.is_empty() {
        tile.setBadgeLabel(None);
    } else {
        let label = NSString::from_str(text);
        tile.setBadgeLabel(Some(label.as_ref()));
    }
    tile.display();
    1
}

/// Set/clear the process dock badge where the platform has a simple native
/// badge API. Empty string clears. 1 applied, 0 unsupported, -1 OS/error.
#[no_mangle]
pub extern "C" fn dd_desktop_set_badge(text: *const c_char) -> c_int {
    let value = if text.is_null() {
        String::new()
    } else {
        unsafe { CStr::from_ptr(text) }
            .to_string_lossy()
            .into_owned()
    };
    #[cfg(target_os = "macos")]
    {
        return set_badge_macos(&value);
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = value;
        0
    }
}

/// Set taskbar progress for a shim window handle. `permille` is 0..=1000.
/// 1 applied, 0 unsupported/missing window, -1 OS/error.
#[no_mangle]
pub extern "C" fn dd_desktop_set_progress(handle: c_int, state: c_int, permille: c_int) -> c_int {
    #[cfg(target_os = "windows")]
    {
        if handle < 0 {
            return 0;
        }
        return set_progress_windows(handle as u32, state, permille);
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = (handle, state, permille);
        0
    }
}
