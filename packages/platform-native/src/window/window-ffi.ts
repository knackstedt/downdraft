// ============================================================================
// window-ffi.ts — FFI bindings to the window/event shim (winit in
// libdowndraft_platform; the dd_window_* symbol names are the frozen ABI)
//
// Loading is LAZY: importing this module does not call dlopen. The shared
// library is opened on the first symbol access (e.g. create_window), so
// tools and tests that never create a window can import this safely.
// ============================================================================

import { assertPlatformAbi } from "../ffi/abi";
import { dlopen, type CFunction, type ptr } from "../ffi/ffi-adapter";
import { resolvePlatformLibrary, resolveShimLibrary } from "../ffi/lib-paths";

/** DD_WINDOW_LIB_PATH override → the unified platform lib (ABI-checked). */
function windowLibPath(): string {
  if (process.env.DD_WINDOW_LIB_PATH) {
    return resolveShimLibrary("downdraft_window", "DD_WINDOW_LIB_PATH");
  }
  const libPath = resolvePlatformLibrary();
  assertPlatformAbi(libPath);
  return libPath;
}

const WINDOW_SPEC: Record<string, CFunction> = {
  dd_window_create: { args: ["cstring", "i32", "i32"], returns: "i32" },
  dd_window_get_subsystem: { args: [], returns: "i32" },
  dd_window_get_size: { args: ["ptr", "ptr"], returns: "void" },
  dd_window_set_title: { args: ["cstring"], returns: "void" },
  dd_window_focus: { args: [], returns: "void" },
  dd_window_poll_event: { args: ["ptr"], returns: "i32" },
  dd_window_wait_event: { args: ["ptr", "u32"], returns: "i32" },
  dd_window_grab_input: { args: ["i32"], returns: "void" },
  dd_window_start_text_input: { args: [], returns: "void" },
  dd_window_stop_text_input: { args: [], returns: "void" },
  dd_window_set_text_input_rect: { args: ["i32", "i32", "i32", "i32"], returns: "void" },
  dd_window_destroy: { args: [], returns: "void" },
  dd_window_delay: { args: ["u32"], returns: "void" },
  // Second arg is the shim window handle (0 = primary). Old libs export the
  // same symbol with a 1-arg signature — a trailing arg is ABI-harmless.
  dd_window_create_wgpu_surface: { args: ["ptr", "i32"], returns: "ptr" },
  dd_window_set_fullscreen: { args: ["i32"], returns: "void" },
  dd_window_get_pos: { args: ["ptr", "ptr"], returns: "void" },
  dd_window_set_pos: { args: ["i32", "i32"], returns: "void" },
  dd_window_get_borders: { args: ["ptr", "ptr", "ptr", "ptr"], returns: "i32" },
  dd_window_set_size: { args: ["i32", "i32"], returns: "void" },
  dd_window_get_display_info: { args: ["ptr", "ptr"], returns: "void" },
  dd_window_set_vsync_wanted: { args: ["i32"], returns: "void" },
  dd_window_request_quit: { args: [], returns: "void" },
  dd_window_pump_stats: { args: ["ptr"], returns: "void" },
  dd_window_show_message_box: { args: ["cstring", "cstring"], returns: "i32" },
  dd_window_set_clipboard: { args: ["cstring"], returns: "void" },
  dd_window_get_clipboard: { args: ["ptr", "i32"], returns: "i32" },
};

// Symbols added after the frozen core spec. Probed via a separate dlopen of
// the same lib (refcounted, cheap) so adapters that bind eagerly (koffi,
// Deno.dlopen) don't fail the whole window-shim load when the .so predates them.
const WINDOW_EXT_SPEC: Record<string, CFunction> = {
  dd_window_set_app_name: { args: ["cstring", "cstring"], returns: "void" },
  dd_window_set_icon_file: { args: ["cstring"], returns: "i32" },
};

let _ext: Partial<WindowExtSymbols> | null = null;

function loadWindowExt(): Partial<WindowExtSymbols> {
  if (_ext) return _ext;
  try {
    const libPath = windowLibPath();
    const { symbols } = dlopen(libPath, WINDOW_EXT_SPEC);
    _ext = symbols as unknown as Partial<WindowExtSymbols>;
  } catch {
    _ext = {};
  }
  return _ext;
}

/** Optional window-identity symbols — absent on libs predating them. */
export const winExt: Partial<WindowExtSymbols> = new Proxy({} as Partial<WindowExtSymbols>, {
  get(_target, prop: string) {
    return (loadWindowExt() as any)[prop];
  },
});

export interface WindowExtSymbols {
  dd_window_set_app_name: (general: string, instance: string) => void;
  dd_window_set_icon_file: (path: string) => number;
}

// Clipboard image/file symbols are a separate optional probe group: adding
// them must not make older libs lose the already-supported app-name/icon ext.
const WINDOW_CLIPBOARD_SPEC: Record<string, CFunction> = {
  dd_window_set_clipboard_image_rgba: { args: ["i32", "i32", "ptr", "i32"], returns: "i32" },
  dd_window_set_clipboard_file: { args: ["cstring"], returns: "i32" },
};

let _clipboardExt: Partial<WindowClipboardExtSymbols> | null = null;

function loadWindowClipboardExt(): Partial<WindowClipboardExtSymbols> {
  if (_clipboardExt) return _clipboardExt;
  try {
    const libPath = windowLibPath();
    const { symbols } = dlopen(libPath, WINDOW_CLIPBOARD_SPEC);
    _clipboardExt = symbols as unknown as Partial<WindowClipboardExtSymbols>;
  } catch {
    _clipboardExt = {};
  }
  return _clipboardExt;
}

/** Optional binary clipboard symbols — absent on libs predating them. */
export const winClipboardExt: Partial<WindowClipboardExtSymbols> = new Proxy({} as Partial<WindowClipboardExtSymbols>, {
  get(_target, prop: string) {
    return (loadWindowClipboardExt() as any)[prop];
  },
});

export interface WindowClipboardExtSymbols {
  dd_window_set_clipboard_image_rgba: (width: number, height: number, data: ptr, len: number) => number;
  dd_window_set_clipboard_file: (path: string) => number;
}

// Drop-file payload pulls (0.15.8+): DD_EVENT_DROP_FILE carries a payload id
// in slot 14; the full path is pulled out-of-band. Kept optional so a slightly
// older lib still delivers the legacy short inline preview.
const WINDOW_DROP_SPEC: Record<string, CFunction> = {
  dd_window_drop_path: { args: ["i32", "ptr", "u32"], returns: "i32" },
};

let _dropExt: Partial<WindowDropSymbols> | null = null;

function loadWindowDropExt(): Partial<WindowDropSymbols> {
  if (_dropExt) return _dropExt;
  try {
    const libPath = windowLibPath();
    const { symbols } = dlopen(libPath, WINDOW_DROP_SPEC);
    _dropExt = symbols as unknown as Partial<WindowDropSymbols>;
  } catch {
    _dropExt = {};
  }
  return _dropExt;
}

/** Optional drop-payload symbols — absent on libs predating them. */
export const winDrop: Partial<WindowDropSymbols> = new Proxy({} as Partial<WindowDropSymbols>, {
  get(_target, prop: string) {
    return (loadWindowDropExt() as any)[prop];
  },
});

export interface WindowDropSymbols {
  /** snprintf semantics — out=null/0 sizes without consuming; a copying pull
   *  consumes the payload and returns the required byte count including NUL. */
  dd_window_drop_path: (id: number, out: ptr, maxLen: number) => number;
}

// Exact committed-text / IME-preedit payload pulls. Optional for the same
// stale-artifact compatibility reason as drop payloads.
const WINDOW_TEXT_SPEC: Record<string, CFunction> = {
  dd_window_text_payload: { args: ["i32", "ptr", "u32"], returns: "i32" },
};

let _textExt: Partial<WindowTextSymbols> | null = null;

function loadWindowTextExt(): Partial<WindowTextSymbols> {
  if (_textExt) return _textExt;
  try {
    const libPath = windowLibPath();
    const { symbols } = dlopen(libPath, WINDOW_TEXT_SPEC);
    _textExt = symbols as unknown as Partial<WindowTextSymbols>;
  } catch {
    _textExt = {};
  }
  return _textExt;
}

/** Optional exact text-payload symbol — absent on libs predating it. */
export const winText: Partial<WindowTextSymbols> = new Proxy({} as Partial<WindowTextSymbols>, {
  get(_target, prop: string) {
    return (loadWindowTextExt() as any)[prop];
  },
});

export interface WindowTextSymbols {
  /** snprintf semantics — out=null/0 sizes without consuming; a copying pull
   *  consumes the payload and returns the required byte count including NUL. */
  dd_window_text_payload: (id: number, out: ptr, maxLen: number) => number;
}

// Precision display/monitor-introspection symbols. Kept as their own probe
// group: missing monitor APIs must not disable clipboard or multi-window
// support on older native libraries.
const WINDOW_DISPLAY_SPEC: Record<string, CFunction> = {
  dd_window_get_display_info_precise: { args: ["ptr", "ptr"], returns: "void" },
  dd_window_get_monitor_count: { args: [], returns: "i32" },
  dd_window_get_monitor_bounds: { args: ["i32", "ptr", "ptr", "ptr", "ptr"], returns: "i32" },
};

let _displayExt: Partial<WindowDisplayExtSymbols> | null = null;

function loadWindowDisplayExt(): Partial<WindowDisplayExtSymbols> {
  if (_displayExt) return _displayExt;
  try {
    const libPath = windowLibPath();
    const { symbols } = dlopen(libPath, WINDOW_DISPLAY_SPEC);
    _displayExt = symbols as unknown as Partial<WindowDisplayExtSymbols>;
  } catch {
    _displayExt = {};
  }
  return _displayExt;
}

/** Optional precision display/monitor symbols — absent on older libs. */
export const winDisplayExt: Partial<WindowDisplayExtSymbols> = new Proxy({} as Partial<WindowDisplayExtSymbols>, {
  get(_target, prop: string) {
    return (loadWindowDisplayExt() as any)[prop];
  },
});

export interface WindowDisplayExtSymbols {
  dd_window_get_display_info_precise: (refreshMillihertzOut: ptr, scaleOut: ptr) => void;
  dd_window_get_monitor_count: () => number;
  dd_window_get_monitor_bounds: (index: number, xOut: ptr, yOut: ptr, widthOut: ptr, heightOut: ptr) => number;
}

// Multi-window symbols (0.4.5+): secondary windows for overlays/splitscreen.
// Separate probe group so a lib predating them still satisfies the core spec.
const WINDOW_MULTI_SPEC: Record<string, CFunction> = {
  dd_window_secondary_create: {
    args: ["cstring", "i32", "i32", "i32", "i32", "i32"],
    returns: "i32",
  },
  dd_window_secondary_destroy: { args: ["i32"], returns: "void" },
  dd_window_secondary_set_visible: { args: ["i32", "i32"], returns: "void" },
  dd_window_secondary_set_hittest: { args: ["i32", "i32"], returns: "i32" },
  dd_window_secondary_set_level: { args: ["i32", "i32"], returns: "void" },
  dd_window_secondary_set_title: { args: ["i32", "cstring"], returns: "void" },
  dd_window_secondary_focus: { args: ["i32"], returns: "void" },
  dd_window_secondary_set_decorations: { args: ["i32", "i32"], returns: "void" },
  dd_window_secondary_set_fullscreen: { args: ["i32", "i32"], returns: "void" },
  dd_window_secondary_get_size: { args: ["i32", "ptr", "ptr"], returns: "void" },
  dd_window_secondary_set_size: { args: ["i32", "i32", "i32"], returns: "void" },
  dd_window_secondary_get_pos: { args: ["i32", "ptr", "ptr"], returns: "void" },
  dd_window_secondary_set_pos: { args: ["i32", "i32", "i32"], returns: "void" },
  dd_window_secondary_grab: { args: ["i32", "i32"], returns: "void" },
};

let _win: Partial<MultiWindowSymbols> | null = null;

function loadMultiWindow(): Partial<MultiWindowSymbols> {
  if (_win) return _win;
  try {
    const libPath = windowLibPath();
    const { symbols } = dlopen(libPath, WINDOW_MULTI_SPEC);
    _win = symbols as unknown as Partial<MultiWindowSymbols>;
  } catch {
    _win = {};
  }
  return _win;
}

/** Optional multi-window symbols — absent on libs predating them. */
export const winMulti: Partial<MultiWindowSymbols> = new Proxy(
  {} as Partial<MultiWindowSymbols>,
  {
    get(_target, prop: string) {
      return (loadMultiWindow() as any)[prop];
    },
  },
);

// Global-hotkey symbols (0.4.7+): X11 XGrabKey on the root window over a
// dedicated connection. Linux-only today — absent or -1 elsewhere.
const WINDOW_HOTKEY_SPEC: Record<string, CFunction> = {
  dd_hotkey_grab: { args: ["u32", "u32"], returns: "i32" },
  dd_hotkey_ungrab: { args: ["i32"], returns: "i32" },
};

let _hotkey: Partial<WindowHotkeySymbols> | null = null;

function loadWindowHotkey(): Partial<WindowHotkeySymbols> {
  if (_hotkey) return _hotkey;
  try {
    const libPath = windowLibPath();
    const { symbols } = dlopen(libPath, WINDOW_HOTKEY_SPEC);
    _hotkey = symbols as unknown as Partial<WindowHotkeySymbols>;
  } catch {
    _hotkey = {};
  }
  return _hotkey;
}

/** Optional global-hotkey symbols — absent on libs predating them. */
export const winHotkey: Partial<WindowHotkeySymbols> = new Proxy(
  {} as Partial<WindowHotkeySymbols>,
  {
    get(_target, prop: string) {
      return (loadWindowHotkey() as any)[prop];
    },
  },
);

export interface WindowHotkeySymbols {
  dd_hotkey_grab: (mods: number, keysym: number) => number;
  dd_hotkey_ungrab: (id: number) => number;
}

// Cross-platform hotkey registration. Separate from the legacy X11 probe
// group: artifacts can support the old pair without these newer symbols, and
// vice versa during development.
const WINDOW_HOTKEY_REGISTER_SPEC: Record<string, CFunction> = {
  dd_hotkey_register: { args: ["cstring", "cstring", "cstring", "u32", "u32"], returns: "i32" },
  dd_hotkey_unregister: { args: ["i32"], returns: "i32" },
};

let _hotkeyRegister: Partial<WindowHotkeyRegisterSymbols> | null = null;

function loadWindowHotkeyRegister(): Partial<WindowHotkeyRegisterSymbols> {
  if (_hotkeyRegister) return _hotkeyRegister;
  try {
    const libPath = windowLibPath();
    const { symbols } = dlopen(libPath, WINDOW_HOTKEY_REGISTER_SPEC);
    _hotkeyRegister = symbols as unknown as Partial<WindowHotkeyRegisterSymbols>;
  } catch {
    _hotkeyRegister = {};
  }
  return _hotkeyRegister;
}

/** Optional cross-platform hotkey symbols — absent on libs predating them. */
export const winHotkeyRegister: Partial<WindowHotkeyRegisterSymbols> = new Proxy(
  {} as Partial<WindowHotkeyRegisterSymbols>,
  {
    get(_target, prop: string) {
      return (loadWindowHotkeyRegister() as any)[prop];
    },
  },
);

export interface WindowHotkeyRegisterSymbols {
  /** accelerator, xdg trigger, description, x11 mods, x11 keysym → positive id. */
  dd_hotkey_register: (
    accelerator: string,
    xdgTrigger: string,
    description: string,
    mods: number,
    keysym: number,
  ) => number;
  dd_hotkey_unregister: (id: number) => number;
}

// Shell badge/progress symbols. Native implementations cover macOS dock
// badges and Windows taskbar progress; Linux intentionally reports
// unsupported here and the JS integration layer uses its DBus fallback.
const WINDOW_SHELL_INTEGRATION_SPEC: Record<string, CFunction> = {
  dd_desktop_set_badge: { args: ["cstring"], returns: "i32" },
  dd_desktop_set_progress: { args: ["i32", "i32", "i32"], returns: "i32" },
};

let _shellIntegration: Partial<WindowShellIntegrationSymbols> | null = null;

function loadWindowShellIntegration(): Partial<WindowShellIntegrationSymbols> {
  if (_shellIntegration) return _shellIntegration;
  try {
    const libPath = windowLibPath();
    const { symbols } = dlopen(libPath, WINDOW_SHELL_INTEGRATION_SPEC);
    _shellIntegration = symbols as unknown as Partial<WindowShellIntegrationSymbols>;
  } catch {
    _shellIntegration = {};
  }
  return _shellIntegration;
}

/** Optional shell badge/progress symbols — absent on libs predating them. */
export const winShellIntegration: Partial<WindowShellIntegrationSymbols> = new Proxy(
  {} as Partial<WindowShellIntegrationSymbols>,
  {
    get(_target, prop: string) {
      return (loadWindowShellIntegration() as any)[prop];
    },
  },
);

export interface WindowShellIntegrationSymbols {
  /** Empty string clears. 1 applied / 0 unsupported / -1 error. */
  dd_desktop_set_badge: (text: string) => number;
  /** state: 0 none, 1 normal, 2 indeterminate, 3 paused, 4 error. */
  dd_desktop_set_progress: (handle: number, state: number, permille: number) => number;
}

// Desktop-window controls (0.9+): primary create options + handle-addressed
// runtime ops. Same lazy-probe pattern as the other optional groups — every
// op resolves handle 0 to the primary, so secondaries and the primary share
// the dd_window_secondary_* family.
const WINDOW_DESKTOP_SPEC: Record<string, CFunction> = {
  dd_window_set_create_options: {
    args: ["i32", "i32", "i32", "i32", "i32", "i32", "i32"],
    returns: "void",
  },
  dd_window_secondary_set_minimized: { args: ["i32", "i32"], returns: "void" },
  dd_window_secondary_set_maximized: { args: ["i32", "i32"], returns: "void" },
  dd_window_secondary_is_maximized: { args: ["i32"], returns: "i32" },
  dd_window_secondary_set_resizable: { args: ["i32", "i32"], returns: "void" },
  dd_window_secondary_set_min_size: { args: ["i32", "i32", "i32"], returns: "void" },
  dd_window_secondary_set_max_size: { args: ["i32", "i32", "i32"], returns: "void" },
  dd_window_secondary_request_attention: { args: ["i32", "i32"], returns: "void" },
  dd_window_secondary_get_theme: { args: ["i32"], returns: "i32" },
  dd_window_secondary_set_close_intercept: { args: ["i32", "i32"], returns: "void" },
};

let _winDesktop: Partial<WindowDesktopSymbols> | null = null;

function loadWindowDesktop(): Partial<WindowDesktopSymbols> {
  if (_winDesktop) return _winDesktop;
  try {
    const libPath = windowLibPath();
    const { symbols } = dlopen(libPath, WINDOW_DESKTOP_SPEC);
    _winDesktop = symbols as unknown as Partial<WindowDesktopSymbols>;
  } catch {
    _winDesktop = {};
  }
  return _winDesktop;
}

/** Optional desktop-window-control symbols — absent on libs predating them. */
export const winDesktop: Partial<WindowDesktopSymbols> = new Proxy(
  {} as Partial<WindowDesktopSymbols>,
  {
    get(_target, prop: string) {
      return (loadWindowDesktop() as any)[prop];
    },
  },
);

// Cursor-shape control is deliberately its own probe group: adding it must
// not make an older platform lib lose the whole desktop-control group.
const WINDOW_CURSOR_SPEC: Record<string, CFunction> = {
  dd_window_secondary_set_cursor: { args: ["i32", "cstring"], returns: "i32" },
};

let _winCursor: Partial<WindowCursorSymbols> | null = null;

function loadWindowCursor(): Partial<WindowCursorSymbols> {
  if (_winCursor) return _winCursor;
  try {
    const libPath = windowLibPath();
    const { symbols } = dlopen(libPath, WINDOW_CURSOR_SPEC);
    _winCursor = symbols as unknown as Partial<WindowCursorSymbols>;
  } catch {
    _winCursor = {};
  }
  return _winCursor;
}

/** Optional CSS-cursor symbols — absent on libs predating them. */
export const winCursor: Partial<WindowCursorSymbols> = new Proxy(
  {} as Partial<WindowCursorSymbols>,
  {
    get(_target, prop: string) {
      return (loadWindowCursor() as any)[prop];
    },
  },
);

export interface WindowCursorSymbols {
  /** Apply a standard CSS cursor name ("default", "text", "pointer", …) to
   *  a window. 1 applied / 0 unknown cursor, missing window, or old lib. */
  dd_window_secondary_set_cursor: (handle: number, name: string) => number;
}

export interface WindowDesktopSymbols {
  /** Pre-create options for the NEXT dd_window_create (primary window) —
   *  WF_* flag bits (authoritative), position (i32 min = WM placement),
   *  min/max inner size (<=0 = unset). Consumed at create. */
  dd_window_set_create_options: (
    flags: number,
    x: number,
    y: number,
    minW: number,
    minH: number,
    maxW: number,
    maxH: number,
  ) => void;
  dd_window_secondary_set_minimized: (handle: number, on: number) => void;
  dd_window_secondary_set_maximized: (handle: number, on: number) => void;
  dd_window_secondary_is_maximized: (handle: number) => number;
  dd_window_secondary_set_resizable: (handle: number, on: number) => void;
  /** 0,0 clears the bound. Physical px. */
  dd_window_secondary_set_min_size: (handle: number, w: number, h: number) => void;
  dd_window_secondary_set_max_size: (handle: number, w: number, h: number) => void;
  dd_window_secondary_request_attention: (handle: number, urgent: number) => void;
  /** 0 unknown / 1 light / 2 dark. */
  dd_window_secondary_get_theme: (handle: number) => number;
  /** Armed: CloseRequested → DD_EVENT_CLOSE_REQUEST (vetoable, stays
   *  mapped); disarmed: legacy hide-then-Quit/WindowClose. */
  dd_window_secondary_set_close_intercept: (handle: number, on: number) => void;
}

// Native dialogs/notifications (0.10+): detached rfd pickers resolve via
// DD_EVENT_DIALOG_RESULT; paths pull through dd_dialog_result_paths.
const WINDOW_DIALOGS_SPEC: Record<string, CFunction> = {
  dd_dialog_open: { args: ["cstring"], returns: "i32" },
  dd_dialog_save: { args: ["cstring"], returns: "i32" },
  dd_dialog_pick_folder: { args: ["cstring"], returns: "i32" },
  dd_dialog_result_paths: { args: ["i32", "ptr", "u32"], returns: "i32" },
  dd_message_box: { args: ["cstring"], returns: "i32" },
  dd_notify: { args: ["cstring"], returns: "i32" },
};

let _winDialogs: Partial<WindowDialogsSymbols> | null = null;

function loadWindowDialogs(): Partial<WindowDialogsSymbols> {
  if (_winDialogs) return _winDialogs;
  try {
    const libPath = windowLibPath();
    const { symbols } = dlopen(libPath, WINDOW_DIALOGS_SPEC);
    _winDialogs = symbols as unknown as Partial<WindowDialogsSymbols>;
  } catch {
    _winDialogs = {};
  }
  return _winDialogs;
}

/** Optional dialog/notify symbols — absent on libs predating them. */
export const winDialogs: Partial<WindowDialogsSymbols> = new Proxy(
  {} as Partial<WindowDialogsSymbols>,
  {
    get(_target, prop: string) {
      return (loadWindowDialogs() as any)[prop];
    },
  },
);

export interface WindowDialogsSymbols {
  /** All take a JSON opts cstring. The pickers return a request id; the
   *  result arrives as DD_EVENT_DIALOG_RESULT (slot0=req_id, slot1=kind
   *  0 cancel / 1 ok / 2 error). */
  dd_dialog_open: (optsJson: string) => number;
  dd_dialog_save: (optsJson: string) => number;
  dd_dialog_pick_folder: (optsJson: string) => number;
  /** snprintf semantics — returns needed byte count, consumes the result
   *  on a successful pull (second call returns 0). */
  dd_dialog_result_paths: (reqId: number, out: ptr, maxLen: number) => number;
  /** Synchronous modal — returns the pressed-button index. */
  dd_message_box: (optsJson: string) => number;
  dd_notify: (optsJson: string) => number;
}

// Native app menus (muda — Windows HMENU / macOS NSMenu). dd_menu_set
// returns 0 on platforms without native menus (Linux, Android) — the app
// then renders the html-ui in-window fallback. Activations arrive as
// DD_EVENT_MENU_ACTION; ids pull one-per-event via dd_menu_next_action.
const WINDOW_MENU_SPEC: Record<string, CFunction> = {
  dd_menu_set: { args: ["cstring"], returns: "i32" },
  dd_menu_remove: { args: [], returns: "i32" },
  dd_menu_set_item_enabled: { args: ["cstring", "i32"], returns: "i32" },
  dd_menu_set_item_checked: { args: ["cstring", "i32"], returns: "i32" },
  dd_menu_popup: { args: ["i32", "i32", "cstring"], returns: "i32" },
  dd_menu_next_action: { args: ["ptr", "u32"], returns: "i32" },
};

let _winMenu: Partial<WindowMenuSymbols> | null = null;

function loadWindowMenu(): Partial<WindowMenuSymbols> {
  if (_winMenu) return _winMenu;
  try {
    const libPath = windowLibPath();
    const { symbols } = dlopen(libPath, WINDOW_MENU_SPEC);
    _winMenu = symbols as unknown as Partial<WindowMenuSymbols>;
  } catch {
    _winMenu = {};
  }
  return _winMenu;
}

/** Optional native-menu symbols — absent on libs predating them (and
 *  present-but-unsupported on Linux/Android, where dd_menu_set → 0). */
export const winMenu: Partial<WindowMenuSymbols> = new Proxy(
  {} as Partial<WindowMenuSymbols>,
  {
    get(_target, prop: string) {
      return (loadWindowMenu() as any)[prop];
    },
  },
);

export interface WindowMenuSymbols {
  /** Install the model's items as the native menu. 1 installed /
   *  0 unsupported platform (use the in-window fallback) / -1 error. */
  dd_menu_set: (modelJson: string) => number;
  /** Detach the installed native menu. 1 removed / 0 none installed. */
  dd_menu_remove: () => number;
  /** 1 applied / 0 unknown id or no menu installed. */
  dd_menu_set_item_enabled: (id: string, on: number) => number;
  /** 1 applied / 0 unknown id, non-check item, or no menu. */
  dd_menu_set_item_checked: (id: string, checked: number) => number;
  /** Show a context menu on the primary window at physical client
   *  coords. 1 shown / 0 unsupported. */
  dd_menu_popup: (x: number, y: number, modelJson: string) => number;
  /** Pull the next queued action id — snprintf semantics; out=null
   *  sizes without consuming. 0 = none queued. */
  dd_menu_next_action: (out: ptr, maxLen: number) => number;
}

// ---------------------------------------------------------------------------
// System tray — create/update/destroy the process-wide tray icon (at most
// one). Item activations land on the same DD_EVENT_MENU_ACTION channel with
// ids namespaced "tray:<id>"; pointer events arrive as DD_EVENT_TRAY_EVENT.
// ---------------------------------------------------------------------------
const WINDOW_TRAY_SPEC: Record<string, CFunction> = {
  dd_tray_create: { args: ["cstring"], returns: "i32" },
  dd_tray_set_icon: { args: ["cstring"], returns: "i32" },
  dd_tray_set_tooltip: { args: ["cstring"], returns: "i32" },
  dd_tray_set_menu: { args: ["cstring"], returns: "i32" },
  dd_tray_destroy: { args: [], returns: "i32" },
};

let _winTray: Partial<WindowTraySymbols> | null = null;

function loadWindowTray(): Partial<WindowTraySymbols> {
  if (_winTray) return _winTray;
  try {
    const libPath = windowLibPath();
    const { symbols } = dlopen(libPath, WINDOW_TRAY_SPEC);
    _winTray = symbols as unknown as Partial<WindowTraySymbols>;
  } catch {
    _winTray = {};
  }
  return _winTray;
}

/** Optional tray symbols — absent on libs predating them; dd_tray_create
 *  returns 0 where no backend is available (Android, or a Linux session
 *  without an SNI watcher). */
export const winTray: Partial<WindowTraySymbols> = new Proxy(
  {} as Partial<WindowTraySymbols>,
  {
    get(_target, prop: string) {
      return (loadWindowTray() as any)[prop];
    },
  },
);

export interface WindowTraySymbols {
  /** Create/replace the tray icon. opts JSON:
   *  { icon: "path.png", title?, tooltip?, menu?: AppMenuModel,
   *    menuOnLeftClick? }. 1 created / 0 unavailable. */
  dd_tray_create: (optsJson: string) => number;
  /** Swap the icon (empty path clears). 1 applied / 0 no tray or decode
   *  failure. */
  dd_tray_set_icon: (path: string) => number;
  /** 1 applied / 0 no tray. */
  dd_tray_set_tooltip: (text: string) => number;
  /** Replace the tray menu — model JSON with item ids namespaced
   *  "tray:<id>" on the action channel. 1 applied / 0 no tray. */
  dd_tray_set_menu: (modelJson: string) => number;
  /** 1 destroyed / 0 no tray. */
  dd_tray_destroy: () => number;
}

export interface MultiWindowSymbols {
  dd_window_secondary_create: (
    title: string,
    x: number,
    y: number,
    width: number,
    height: number,
    flags: number,
  ) => number;
  dd_window_secondary_destroy: (handle: number) => void;
  dd_window_secondary_set_visible: (handle: number, visible: number) => void;
  dd_window_secondary_set_hittest: (handle: number, hittest: number) => number;
  dd_window_secondary_set_level: (handle: number, level: number) => void;
  dd_window_secondary_set_title: (handle: number, title: string) => void;
  dd_window_secondary_focus: (handle: number) => void;
  dd_window_secondary_set_decorations: (handle: number, on: number) => void;
  dd_window_secondary_set_fullscreen: (handle: number, enabled: number) => void;
  dd_window_secondary_get_size: (handle: number, wOut: ptr, hOut: ptr) => void;
  dd_window_secondary_set_size: (handle: number, width: number, height: number) => void;
  dd_window_secondary_get_pos: (handle: number, xOut: ptr, yOut: ptr) => void;
  dd_window_secondary_set_pos: (handle: number, x: number, y: number) => void;
  dd_window_secondary_grab: (handle: number, grab: number) => void;
}

// dd_window_secondary_create flag bits (native-rs WF_*)
export const DD_WIN_RESIZABLE = 1;
export const DD_WIN_DECORATIONS = 2;
export const DD_WIN_TRANSPARENT = 4;
export const DD_WIN_ALWAYS_ON_TOP = 8;
export const DD_WIN_SKIP_TASKBAR = 16;
export const DD_WIN_CLICK_THROUGH = 32;
export const DD_WIN_HIDDEN = 64;

let _winCore: WindowSymbols | null = null;

function loadWindow(): WindowSymbols {
  if (_winCore) return _winCore;
  // Resolution order: explicit DD_WINDOW_LIB_PATH override → unified Rust
  // platform lib (downdraft_platform, winit + wgpu surface).
  const libPath = windowLibPath();
  const { symbols } = dlopen(libPath, WINDOW_SPEC);
  _winCore = symbols as unknown as WindowSymbols;
  return _winCore;
}

/** The native window shim symbols — lazily dlopen()d on first access. */
export const win: WindowSymbols = new Proxy({} as WindowSymbols, {
  get(_target, prop: string) {
    const lib = loadWindow();
    const fn = (lib as any)[prop];
    if (fn === undefined) {
      throw new Error(`window shim has no symbol "${prop}"`);
    }
    return fn;
  },
});

export interface WindowSymbols {
  dd_window_create: (title: string, width: number, height: number) => number;
  dd_window_get_subsystem: () => number;
  dd_window_get_size: (widthOut: ptr, heightOut: ptr) => void;
  dd_window_set_title: (title: string) => void;
  dd_window_focus: () => void;
  dd_window_poll_event: (dataOut: ptr) => number;
  dd_window_wait_event: (dataOut: ptr, timeoutMs: number) => number;
  dd_window_grab_input: (grab: number) => void;
  dd_window_start_text_input: () => void;
  dd_window_stop_text_input: () => void;
  dd_window_set_text_input_rect: (x: number, y: number, w: number, h: number) => void;
  dd_window_destroy: () => void;
  dd_window_delay: (ms: number) => void;
  dd_window_create_wgpu_surface: (instance: ptr, window: number) => ptr;
  dd_window_set_fullscreen: (enabled: number) => void;
  dd_window_get_pos: (xOut: ptr, yOut: ptr) => void;
  dd_window_set_pos: (x: number, y: number) => void;
  dd_window_get_borders: (topOut: ptr, leftOut: ptr, bottomOut: ptr, rightOut: ptr) => number;
  dd_window_set_size: (width: number, height: number) => void;
  dd_window_get_display_info: (refreshOut: ptr, scaleOut: ptr) => void;
  dd_window_set_vsync_wanted: (wanted: number) => void;
  dd_window_request_quit: () => void;
  dd_window_pump_stats: (out: ptr) => void;
  dd_window_show_message_box: (title: string, message: string) => number;
  dd_window_set_clipboard: (text: string) => void;
  dd_window_get_clipboard: (out: ptr, maxLen: number) => number;
}

// Event type constants (matching native-rs/src/window/events.rs)
export const DD_EVENT_NONE = 0;
export const DD_EVENT_QUIT = 1;
export const DD_EVENT_KEY_DOWN = 2;
export const DD_EVENT_KEY_UP = 3;
export const DD_EVENT_MOUSE_MOVE = 4;
export const DD_EVENT_MOUSE_DOWN = 5;
export const DD_EVENT_MOUSE_UP = 6;
export const DD_EVENT_WHEEL = 7;
export const DD_EVENT_RESIZE = 8;
export const DD_EVENT_TEXT_INPUT = 9;
export const DD_EVENT_IME_PREEDIT = 27;
export const DD_EVENT_FOCUS_LOST = 10;
export const DD_EVENT_MOVED = 11;
export const DD_EVENT_DROP_FILE = 12;
export const DD_EVENT_FOCUS_GAINED = 13;
export const DD_EVENT_SCALE_CHANGED = 14;
// Mobile lifecycle/input (Android): TOUCH slots are [phase, x, y, id];
// SUSPENDED/RESUMED bracket the loss/recreation of the native window.
export const DD_EVENT_TOUCH = 15;
export const DD_EVENT_SUSPENDED = 16;
export const DD_EVENT_RESUMED = 17;
// Android Choreographer tick — slot0 is a wrapping u32 of vsync microseconds.
export const DD_EVENT_VSYNC = 18;
// Secondary-window close request — the owning window's "close" fires but no
// process quit. Every event's i32 slot 15 carries the owning window handle.
export const DD_EVENT_WINDOW_CLOSE = 19;
// Global hotkey fired — slot 0 carries the dd_hotkey_grab id.
export const DD_EVENT_HOTKEY = 20;
// Vetoable close request — pushed only while the window's close intercept
// is armed (dd_window_secondary_set_close_intercept). The window stays
// mapped; JS decides whether anything closes.
export const DD_EVENT_CLOSE_REQUEST = 21;
// OS occlusion report — slot0 = 1 fully occluded, 0 revealed. Delivered
// where winit reports it (Wayland/macOS/Android); absent elsewhere.
export const DD_EVENT_OCCLUDED = 22;
// Theme changed — slot0 = 0 unknown / 1 light / 2 dark.
export const DD_EVENT_THEME_CHANGED = 23;
// A dd_dialog_* request completed — slot0 = req_id, slot1 = kind
// (0 cancel / 1 ok / 2 error). Paths are pulled with dd_dialog_result_paths.
export const DD_EVENT_DIALOG_RESULT = 24;
// A native menu item was activated — the item id is pulled with
// dd_menu_next_action (one queued id per event).
export const DD_EVENT_MENU_ACTION = 25;
// Tray pointer event — slots: [0] kind (1 click / 2 double / 3 enter /
// 4 move / 5 leave), [1] button (1 left / 2 right / 3 middle), [2] state
// (0 up / 1 down), [3-4] screen x/y.
export const DD_EVENT_TRAY_EVENT = 26;

// Key-modifier bitmask (native-rs wire values)
export const KMOD_SHIFT = 0x0001 | 0x0002; // LSHIFT | RSHIFT
export const KMOD_CTRL = 0x0040 | 0x0080;  // LCTRL | RCTRL
export const KMOD_ALT = 0x0100 | 0x0200;   // LALT | RALT
export const KMOD_GUI = 0x0400 | 0x0800;   // LGUI | RGUI (meta)

/** Convert wire button-state bitmask (1<<n-1) to DOM `buttons` (0:l,1:r,2:m). */
export function wireButtonsToDom(buttons: number): number {
  return (buttons & 0b001)         // left
    | ((buttons & 0b100) >> 1)     // right  (wire bit2 → DOM bit1)
    | ((buttons & 0b010) << 1);    // middle (wire bit1 → DOM bit2)
}
