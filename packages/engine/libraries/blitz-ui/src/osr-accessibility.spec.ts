// AccessKit extraction boundary tests for the native OSR cdylib.
// Runs when the loaded artifact exports dd_osr_accessibility_tree; older
// dev artifacts report caps.accessibility=false and the spec skips.

import { describe, expect, it } from "bun:test";
import { OsrDoc } from "./native-osr-ffi";

const HTML = `<html><body style="margin:0"><main>
  <h1>Hello</h1>
  <button id="save" aria-label="Save document" style="width:80px;height:24px">Save</button>
  <input id="field" value="abc" style="width:120px;height:24px">
  <textarea id="notes">multi</textarea>
</main></body></html>`;

function open() {
  const doc = OsrDoc.create(320, 180, 1, HTML);
  if (!doc) throw new Error("doc create failed");
  return doc;
}

describe.skipIf(!OsrDoc.caps.accessibility)("osr accessibility extraction", () => {
  it("serializes a JSON-safe AccessKit tree with roles, values, and bounds", () => {
    const doc = open();
    const tree = doc.accessibilityTree();
    doc.destroy();
    expect(tree).not.toBeNull();
    expect(tree?.treeId).toMatch(/^[0-9a-f-]{36}$/);
    expect(tree?.tree?.root).toBeGreaterThan(0);
    expect(tree?.tree?.root).toBeLessThan(2 ** 53);
    expect(tree?.nodes.every(([id]) => id < 2 ** 53)).toBe(true);

    const roles = new Map(tree?.nodes.map(([id, n]) => [id, n.role]) ?? []);
    expect([...roles.values()]).toContain("button");
    expect([...roles.values()]).toContain("textInput");
    expect([...roles.values()]).toContain("multilineTextInput");

    const button = tree?.nodes.find(([, n]) => n.role === "button")?.[1];
    expect(button?.properties.label).toBe("Save document");
    expect(button?.properties.bounds).toMatchObject({ x0: expect.any(Number), y0: expect.any(Number), x1: expect.any(Number), y1: expect.any(Number) });
    expect(button?.actions).not.toBe(0);

    const input = tree?.nodes.find(([, n]) => n.role === "textInput")?.[1];
    expect(input?.properties.value).toBe("abc");
    expect(input?.actions).not.toBe(0);

    const saveText = tree?.nodes.find(([, n]) => n.role === "textRun" && n.properties.value === "Save")?.[1];
    const textBounds = saveText?.properties.bounds as { x0: number; y0: number; x1: number; y1: number } | undefined;
    expect(textBounds).toBeTruthy();
    expect(textBounds!.x1).toBeGreaterThan(textBounds!.x0);
    expect(textBounds!.y1).toBeGreaterThan(textBounds!.y0);
  });

  it("exposes native control state and fallback accessible names", () => {
    const doc = OsrDoc.create(240, 100, 1, `<html><body style="margin:0">
      <input id="ro" value="locked" readonly required disabled>
      <input id="btn" type="button" value="Apply">
      <img id="img" alt="Logo" style="width:10px;height:10px">
    </body></html>`);
    if (!doc) throw new Error("doc create failed");
    const roId = doc.query("#ro");
    const btnId = doc.query("#btn");
    const imgId = doc.query("#img");
    const tree = doc.accessibilityTree();
    doc.destroy();
    const at = (id: number) => tree?.nodes.find(([nid]) => nid === id)?.[1];
    // AccessKit flag bit order: required=1<<2, readOnly=1<<8, disabled=1<<9.
    expect((at(roId)?.flags ?? 0) & (1 << 2)).not.toBe(0);
    expect((at(roId)?.flags ?? 0) & (1 << 8)).not.toBe(0);
    expect((at(roId)?.flags ?? 0) & (1 << 9)).not.toBe(0);
    expect(at(btnId)?.properties.label).toBe("Apply");
    expect(at(imgId)?.properties.label).toBe("Logo");
  });

  it("setText updates a textarea editor exposed to SetValue actions", () => {
    const doc = open();
    const notes = doc.query("#notes");
    expect(notes).not.toBe(0);
    doc.setText(notes, "replacement");
    const tree = doc.accessibilityTree();
    doc.destroy();
    const input = tree?.nodes.find(([id]) => id === notes)?.[1];
    expect(input?.role).toBe("multilineTextInput");
    expect(input?.properties.value).toBe("replacement");
  });

  it("tracks live checkbox toggled state after activation", () => {
    const doc = OsrDoc.create(120, 60, 1, `<html><body style="margin:0"><input id="check" type="checkbox" checked style="width:40px;height:40px"></body></html>`);
    if (!doc) throw new Error("doc create failed");
    const check = doc.query("#check");
    const before = doc.accessibilityTree()?.nodes.find(([id]) => id === check)?.[1];
    expect(before?.properties.toggled).toBe("true");
    doc.pointerMove(20, 20);
    doc.pointerDown(20, 20, "left");
    doc.pointerUp(20, 20, "left");
    const after = doc.accessibilityTree()?.nodes.find(([id]) => id === check)?.[1];
    doc.destroy();
    expect(after?.properties.toggled).toBe("false");
  });

  it("falls back to document focus when a focused node becomes hidden", () => {
    const doc = open();
    const field = doc.query("#field");
    doc.focus(field);
    doc.setAttr(field, "style", "display:none");
    const tree = doc.accessibilityTree();
    doc.destroy();
    expect(tree?.nodes.some(([id]) => id === field)).toBe(false);
    expect(tree?.focus).toBe(tree?.tree?.root);
  });

  it("tracks live input values and document focus", () => {
    const doc = open();
    const field = doc.query("#field");
    expect(field).not.toBe(0);
    doc.focus(field);
    doc.setAttr(field, "value", "changed");
    const tree = doc.accessibilityTree();
    doc.destroy();

    expect(tree?.focus).toBe(field);
    const input = tree?.nodes.find(([id]) => id === field)?.[1];
    expect(input?.properties.value).toBe("changed");
  });
});
