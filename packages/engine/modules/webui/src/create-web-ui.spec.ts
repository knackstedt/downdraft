import { describe, expect, test } from "bun:test";
import type { RendererModuleContext, ScreenUiCompositor } from "@downdraft/engine/module/renderer-module";
import { createWebUi } from "./create-web-ui";

function harness() {
  const compositors: ScreenUiCompositor[] = [];
  const bus = {
    onPointerMove: () => () => undefined,
    onPointerDown: () => () => undefined,
    onPointerUp: () => () => undefined,
    onWheel: () => () => undefined,
    onKeyDown: () => () => undefined,
    onKeyUp: () => () => undefined,
  };
  const ctx = {
    getDevice: () => null,
    getFormat: () => "bgra8unorm",
    getSurface: () => ({ scaleFactor: 1, width: 640, height: 480 }),
    getInputBus: () => bus,
    registerUiCompositor: (c: ScreenUiCompositor) => {
      compositors.push(c);
      return () => undefined;
    },
    onFrame: () => () => undefined,
    onDispose: () => undefined,
    requestFrame: () => undefined,
  } as unknown as RendererModuleContext;
  return { ctx, compositors };
}

describe("createWebUi damage reporting", () => {
  test("an empty panel tier reports clean instead of implicitly always-dirty", () => {
    const h = harness();
    const mod = createWebUi({ build: () => undefined });
    mod.register(h.ctx);
    expect(h.compositors.length).toBe(1);
    expect(h.compositors[0]!.hasContent()).toBe(false);
    expect(h.compositors[0]!.takeDirty?.()).toBe(false);
  });
});
