import { describe, expect, test } from "bun:test";
import { keysymFor, parseAccelerator, xdgTriggerFor } from "./global-hotkeys";

describe("global hotkey accelerator parsing", () => {
  test("parses modifiers and named keys for X11", () => {
    expect(parseAccelerator("Ctrl+Shift+F1")).toEqual({ mods: 1 | 4, keysym: 0xffbe });
    expect(parseAccelerator("Alt+MediaPlayPause")).toEqual({ mods: 8, keysym: 0x1008ff14 });
  });

  test("supports CmdOrCtrl and preserves plus as the key", () => {
    const parsed = parseAccelerator("CmdOrCtrl++");
    expect(parsed).not.toBeNull();
    expect(parsed!.keysym).toBe(0x2b);
    expect(parseAccelerator("Ctrl+Plus")!.keysym).toBe(0x2b);
  });

  test("rejects unknown modifiers and keys", () => {
    expect(parseAccelerator("Banana+F1")).toBeNull();
    expect(parseAccelerator("Ctrl+DefinitelyNotAKey")).toBeNull();
  });

  test("converts common chords to XDG portal trigger syntax", () => {
    expect(xdgTriggerFor("Ctrl+Shift+Space")).toBe("CTRL+SHIFT+space");
    expect(xdgTriggerFor("Alt+Return")).toBe("ALT+Return");
    expect(xdgTriggerFor("Super+num5")).toBe("LOGO+KP_5");
    expect(xdgTriggerFor("Ctrl+F12")).toBe("CTRL+F12");
    expect(xdgTriggerFor("Ctrl+[")).toBe("CTRL+bracketleft");
    expect(xdgTriggerFor("Ctrl+BracketLeft")).toBe("CTRL+bracketleft");
    expect(parseAccelerator("Ctrl+Comma")!.keysym).toBe(0x2c);
  });

  test("rejects chords the portal grammar cannot represent", () => {
    expect(xdgTriggerFor("AltGr+A")).toBeNull();
    expect(xdgTriggerFor("Ctrl+DefinitelyNotAKey")).toBeNull();
  });

  test("maps numpad keys for X11", () => {
    expect(keysymFor("num5")).toBe(0xffb5);
    expect(keysymFor("numadd")).toBe(0xffab);
  });
});
