// ============================================================================
// osr-ime.spec.ts — composition-aware IME input regressions
//
// Requires the native-osr cdylib; skips when it hasn't been built. A stale
// artifact without dd_osr_ime makes the focused assertions no-op rather than
// failing unrelated local development runs.
// ============================================================================

import { describe, expect, it } from "bun:test";
import { existsSync } from "node:fs";
import { resolve } from "node:path";

import { OsrDoc } from "./native-osr-ffi";

const LIB = resolve(import.meta.dir, "../native-osr/target/release/libdowndraft_blitz_osr.so");
const haveLib = existsSync(LIB);

describe.skipIf(!haveLib)("osr IME composition", () => {
  it("preedit stays out of the value; commit replaces composition exactly once", () => {
    if (!OsrDoc.caps.ime) return; // stale dev artifact — rebuild native-osr for this regression
    const doc = OsrDoc.create(240, 80, 1, `<html><body style="margin:0"><input id="field" style="width:220px;height:30px"></body></html>`);
    if (!doc) throw new Error("doc create failed");
    doc.frame();
    const field = doc.query("#field");
    expect(field).not.toBe(0);
    expect(doc.focus(field)).toBe(true);
    doc.pollEvents();

    // \u304b\u306a is six UTF-8 bytes. Preedit is visible/marked in the editor but is
    // deliberately excluded from the control's committed value and DOM input events.
    expect(doc.imePreedit("\u304b\u306a", 0, 6)).toBe(true);
    // Marked text damages/rerasterizes the input instead of remaining invisible.
    expect(doc.frame()).not.toBeNull();
    expect(doc.getAttr(field, "value")).toBe("");
    expect(doc.pollEvents().some((e) => e.t === "input")).toBe(false);

    // No terminal empty preedit — some platforms deliver Commit directly.
    // The editor must retire the marked range before inserting the commit.
    expect(doc.imeCommit("\u304b\u306a")).toBe(true);
    expect(doc.getAttr(field, "value")).toBe("\u304b\u306a");
    const inputEvents = doc.pollEvents().filter((e) => e.t === "input");
    expect(inputEvents.length).toBe(1);
    expect(inputEvents[0]!.v).toBe("\u304b\u306a");

    // Ordinary commit-shaped printable input still inserts when no composition is active.
    expect(doc.imeCommit("x")).toBe(true);
    expect(doc.getAttr(field, "value")).toBe("\u304b\u306ax");

    // Disabling text input discards an in-flight composition rather than
    // leaking it into the next commit.
    expect(doc.imePreedit("a", 0, 1)).toBe(true);
    expect(doc.imeDisabled()).toBe(true);
    expect(doc.imeCommit("b")).toBe(true);
    expect(doc.getAttr(field, "value")).toBe("\u304b\u306axb");
    doc.destroy();
  });

  test("keydown character identity alone does not duplicate commit insertion", () => {
    if (!OsrDoc.caps.ime) return;
    const doc = OsrDoc.create(240, 80, 1, `<html><body style="margin:0"><input id="field" style="width:220px;height:30px"></body></html>`);
    if (!doc) throw new Error("doc create failed");
    doc.frame();
    const field = doc.query("#field");
    expect(field).not.toBe(0);
    expect(doc.focus(field)).toBe(true);
    doc.pollEvents();

    // Real native keydowns carry key identity but no insertion text; insertion
    // arrives as the following commit/textinput event. The keydown itself must
    // not insert, or ordinary typing doubles.
    doc.key(true, "x", "KeyX");
    doc.key(false, "x", "KeyX");
    expect(doc.getAttr(field, "value")).toBe("");
    expect(doc.imeCommit("x")).toBe(true);
    expect(doc.getAttr(field, "value")).toBe("x");

    // Explicitly text-bearing synthetic keys (the virtual keyboard path)
    // still insert through the key event when there is no separate commit.
    doc.key(true, "y", "KeyY", "y");
    expect(doc.getAttr(field, "value")).toBe("xy");
    doc.destroy();
  });
});
