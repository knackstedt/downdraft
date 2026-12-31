// ============================================================================
// global-hotkeys.ts — accelerator → native/portal global-shortcut bridge
//
// Apps register Electron-style accelerators ("Ctrl+Shift+F1", "CmdOrCtrl+K",
// "MediaPlayPause"). Linux/X11 uses XGrabKey through the legacy mods+keysym
// form, Linux/Wayland uses the XDG GlobalShortcuts portal through the
// Freedesktop trigger form, and Windows/macOS parse the original accelerator
// in native code. Activations arrive as HOTKEY events on the shared queue.
//
// Wayland portal permission is asynchronous and compositor-controlled: a
// positive registration means the portal actor accepted the shortcut set,
// not that the user has already granted or preserved the exact preferred key.
// ============================================================================

import { createLogger } from "@downdraft/engine/util/logger";
import { winHotkey, winHotkeyRegister } from "./window-ffi";

const log = createLogger("info");

// XCB modifier mask bits (xcb.h / xproto.h)
const XCB_SHIFT = 1;
const XCB_CONTROL = 4;
const XCB_MOD1 = 8; // Alt
const XCB_MOD5 = 128; // AltGr / ISO_Level3
const XCB_MOD4 = 64; // Super / Meta / Cmd

const MOD_TOKENS: Record<string, number> = {
  ctrl: XCB_CONTROL,
  control: XCB_CONTROL,
  shift: XCB_SHIFT,
  alt: XCB_MOD1,
  option: XCB_MOD1,
  meta: XCB_MOD4,
  super: XCB_MOD4,
  cmd: XCB_MOD4,
  command: XCB_MOD4,
  altgr: XCB_MOD5,
};

function isCmdOrCtrlToken(token: string): boolean {
  return token === "cmdorctrl"
    || token === "commandorcontrol"
    || token === "cmdorcontrol"
    || token === "commandorctrl";
}

function cmdOrCtrlXcb(): number {
  return process.platform === "darwin" ? XCB_MOD4 : XCB_CONTROL;
}

// X11 keysyms for named keys (keysymdef.h). Letters/digits map directly
// onto their lowercase ASCII codepoint — handled in keysymFor().
const KEYSYMS: Record<string, number> = {
  escape: 0xff1b, esc: 0xff1b,
  backspace: 0xff08, tab: 0xff09,
  return: 0xff0d, enter: 0xff0d,
  space: 0x20, spacebar: 0x20,
  insert: 0xff63, ins: 0xff63,
  delete: 0xffff, del: 0xffff,
  home: 0xff50, end: 0xff57,
  pageup: 0xff55, prior: 0xff55, pagedown: 0xff56, next: 0xff56,
  left: 0xff51, up: 0xff52, right: 0xff53, down: 0xff54,
  printscreen: 0xff61, print: 0xff61, scrolllock: 0xff14, pausebreak: 0xff13,
  numlock: 0xff7f, capslock: 0xffe5,
  plus: 0x2b,
  backquote: 0x60, backslash: 0x5c, bracketleft: 0x5b, bracketright: 0x5d,
  comma: 0x2c, equal: 0x3d, minus: 0x2d, period: 0x2e,
  semicolon: 0x3b, apostrophe: 0x27, quote: 0x27, slash: 0x2f,
  num0: 0xffb0, num1: 0xffb1, num2: 0xffb2, num3: 0xffb3, num4: 0xffb4,
  num5: 0xffb5, num6: 0xffb6, num7: 0xffb7, num8: 0xffb8, num9: 0xffb9,
  numadd: 0xffab, numsub: 0xffad, nummult: 0xffaa, numdiv: 0xffaf,
  numdec: 0xffae, numenter: 0xff8d,
  // XF86 multimedia keys (XF86keysym.h)
  mediaplaypause: 0x1008ff14, mediaplay: 0x1008ff14,
  mediapause: 0x1008ff31, mediastop: 0x1008ff15,
  mediatrackprevious: 0x1008ff16, mediaprevious: 0x1008ff16,
  mediatracknext: 0x1008ff17, medianext: 0x1008ff17,
  volumemute: 0x1008ff12, volumedown: 0x1008ff11, volumeup: 0x1008ff13,
  audiomicmute: 0x1008ff18,
};

/** Split an accelerator into modifier tokens and one key, preserving "+" as
 *  a bindable key ("Ctrl++" and "+" itself). */
function splitAccelerator(accel: string): { modifiers: string[]; key: string } | null {
  const trimmed = accel.trim();
  if (!trimmed) return null;
  const pos = trimmed.lastIndexOf("+");
  if (pos < 0) return { modifiers: [], key: trimmed };
  const rawKey = trimmed.slice(pos + 1).trim();
  if (!rawKey) {
    const modifierText = trimmed.slice(0, pos).replace(/\+$/, "");
    return {
      modifiers: modifierText ? modifierText.split("+").map((p) => p.trim()).filter(Boolean) : [],
      key: "+",
    };
  }
  return {
    modifiers: trimmed.slice(0, pos).split("+").map((p) => p.trim()).filter(Boolean),
    key: rawKey,
  };
}

/** Key name → X11 keysym, or 0 if unmappable. */
export function keysymFor(name: string): number {
  const n = name.trim().toLowerCase();
  if (!n) return 0;
  if (/^f([1-9]|1[0-9]|2[0-4])$/.test(n)) return 0xffbd + parseInt(n.slice(1), 10);
  if (KEYSYMS[n] !== undefined) return KEYSYMS[n];
  // Printable ASCII (a-z, 0-9, punctuation) is its own keysym lowercase.
  if (n.length === 1) {
    const c = n.charCodeAt(0);
    if (c >= 0x20 && c < 0x7f) return c;
  }
  return 0;
}

/** "Ctrl+Shift+F1" → { mods, keysym } or null when unmappable. */
export function parseAccelerator(accel: string): { mods: number; keysym: number } | null {
  const split = splitAccelerator(accel);
  if (!split) return null;
  let mods = 0;
  let invalid = false;
  split.modifiers.forEach((part) => {
    const token = part.toLowerCase();
    if (isCmdOrCtrlToken(token)) {
      mods |= cmdOrCtrlXcb();
    } else if (MOD_TOKENS[token] !== undefined) {
      mods |= MOD_TOKENS[token];
    } else {
      invalid = true;
    }
  });
  if (invalid) return null;
  const keysym = keysymFor(split.key);
  return keysym ? { mods, keysym } : null;
}

const XDG_NAMED_KEYS: Record<string, string> = {
  escape: "Escape", esc: "Escape",
  backspace: "BackSpace", tab: "Tab",
  return: "Return", enter: "Return",
  space: "space", spacebar: "space",
  insert: "Insert", ins: "Insert",
  delete: "Delete", del: "Delete",
  home: "Home", end: "End",
  pageup: "Page_Up", prior: "Page_Up",
  pagedown: "Page_Down", next: "Page_Down",
  left: "Left", up: "Up", right: "Right", down: "Down",
  printscreen: "Print", print: "Print",
  scrolllock: "Scroll_Lock", pausebreak: "Pause",
  numlock: "Num_Lock", capslock: "Caps_Lock",
  "`": "grave", backquote: "grave", "\\": "backslash", backslash: "backslash",
  "[": "bracketleft", bracketleft: "bracketleft", "]": "bracketright", bracketright: "bracketright",
  ";": "semicolon", semicolon: "semicolon", "'": "apostrophe", apostrophe: "apostrophe", quote: "apostrophe",
  ",": "comma", comma: "comma", ".": "period", period: "period", "/": "slash", slash: "slash",
  "-": "minus", minus: "minus", "=": "equal", equal: "equal", "+": "plus", plus: "plus",
  num0: "KP_0", num1: "KP_1", num2: "KP_2", num3: "KP_3", num4: "KP_4",
  num5: "KP_5", num6: "KP_6", num7: "KP_7", num8: "KP_8", num9: "KP_9",
  numadd: "KP_Add", numsub: "KP_Subtract", nummult: "KP_Multiply",
  numdiv: "KP_Divide", numdec: "KP_Decimal", numenter: "KP_Enter",
  mediaplaypause: "XF86AudioPlay", mediaplay: "XF86AudioPlay",
  mediapause: "XF86AudioPause", mediastop: "XF86AudioStop",
  mediatrackprevious: "XF86AudioPrev", mediaprevious: "XF86AudioPrev",
  mediatracknext: "XF86AudioNext", medianext: "XF86AudioNext",
  volumemute: "XF86AudioMute", volumedown: "XF86AudioLowerVolume",
  volumeup: "XF86AudioRaiseVolume", audiomicmute: "XF86AudioMicMute",
};

function xdgKeyNameFor(name: string): string | null {
  const n = name.trim().toLowerCase();
  if (!n) return null;
  if (/^f([1-9]|1[0-9]|2[0-4])$/.test(n)) return `F${parseInt(n.slice(1), 10)}`;
  if (XDG_NAMED_KEYS[n]) return XDG_NAMED_KEYS[n];
  if (/^[a-z0-9]$/.test(n)) return n;
  return null;
}

/** Convert an Electron-style accelerator to the Freedesktop shortcuts-spec
 *  trigger used by org.freedesktop.portal.GlobalShortcuts. Null means the
 *  chord is not representable (currently AltGr or an unknown key). */
export function xdgTriggerFor(accel: string): string | null {
  const split = splitAccelerator(accel);
  if (!split) return null;
  const modifiers: string[] = [];
  let invalid = false;
  split.modifiers.forEach((part) => {
    const token = part.toLowerCase();
    if (isCmdOrCtrlToken(token) || token === "ctrl" || token === "control") {
      if (!modifiers.includes("CTRL")) modifiers.push("CTRL");
    } else if (token === "shift") {
      if (!modifiers.includes("SHIFT")) modifiers.push("SHIFT");
    } else if (token === "alt" || token === "option") {
      if (!modifiers.includes("ALT")) modifiers.push("ALT");
    } else if (token === "meta" || token === "super" || token === "cmd" || token === "command") {
      if (!modifiers.includes("LOGO")) modifiers.push("LOGO");
    } else {
      // AltGr is a layout-level modifier and modifier-only/mouse/exotic-key
      // chords are outside the current portal trigger grammar.
      invalid = true;
    }
  });
  const key = xdgKeyNameFor(split.key);
  if (invalid || !key) return null;
  return [...modifiers, key].join("+");
}

// id → callback; native-window.ts dispatches HOTKEY events here.
const handlers = new Map<number, () => void>();

/** Called by the event pump when DD_EVENT_HOTKEY arrives (slot 0 = id). */
export function fireGlobalHotkey(id: number): void {
  try {
    handlers.get(id)?.();
  } catch (e) {
    log.error("hotkey", `global hotkey ${id} handler error: ${e}`);
  }
}

/** Returns true when either the cross-platform or legacy native hotkey FFI
 *  pair is present. Presence is not a platform-capability guarantee. */
export function globalHotkeySupported(): boolean {
  return (typeof winHotkeyRegister.dd_hotkey_register === "function"
    && typeof winHotkeyRegister.dd_hotkey_unregister === "function")
    || (typeof winHotkey.dd_hotkey_grab === "function"
      && typeof winHotkey.dd_hotkey_ungrab === "function");
}

export interface GlobalHotkeyOptions {
  /** User-readable action shown in the Wayland portal consent/settings UI.
   *  Prefer "Toggle overlay" over repeating the key chord. */
  description?: string;
}

/**
 * Register a global hotkey. Returns an unregister function, or null when the
 * accelerator can't be parsed, the chord conflicts, or the platform backend
 * is unavailable. On Wayland the returned registration can still be refused
 * or remapped by the compositor/user through the portal; activations simply
 * never arrive in that case.
 */
export function registerGlobalHotkey(
  accelerator: string,
  callback: () => void,
  options: GlobalHotkeyOptions = {},
): (() => void) | null {
  const parsed = parseAccelerator(accelerator);
  if (!parsed) {
    log.warn("hotkey", `unmappable accelerator "${accelerator}"`);
    return null;
  }

  const register = winHotkeyRegister.dd_hotkey_register;
  const unregister = winHotkeyRegister.dd_hotkey_unregister;
  if (register && unregister) {
    const xdgTrigger = xdgTriggerFor(accelerator) ?? "";
    const id = register(
      accelerator,
      xdgTrigger,
      options.description ?? "",
      parsed.mods,
      parsed.keysym,
    );
    if (id > 0) {
      handlers.set(id, callback);
      log.info("hotkey", `global hotkey "${accelerator}" registered (id ${id})`);
      return () => {
        handlers.delete(id);
        try { unregister(id); } catch { /* best effort */ }
      };
    }
    log.warn("hotkey", `registration failed for "${accelerator}" (${id})`);
    return null;
  }

  // Legacy artifact fallback: X11-only mods+keysym symbols.
  const grab = winHotkey.dd_hotkey_grab;
  const ungrab = winHotkey.dd_hotkey_ungrab;
  if (!grab || !ungrab) return null;
  const id = grab(parsed.mods, parsed.keysym);
  if (id <= 0) {
    log.warn("hotkey", `grab failed for "${accelerator}" (${id})`);
    return null;
  }
  handlers.set(id, callback);
  log.info("hotkey", `global hotkey "${accelerator}" registered (id ${id})`);
  return () => {
    handlers.delete(id);
    try { ungrab(id); } catch { /* best effort */ }
  };
}
