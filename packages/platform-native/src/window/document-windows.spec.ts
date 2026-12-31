// ============================================================================
// document-windows.spec.ts — document-style multi-window lifecycle semantics
// using mocked NativeWindow instances (no display required).
// ============================================================================

import { describe, expect, it } from "bun:test";
import { AppWindow } from "./app-window";
import { DocumentWindowManager } from "./document-windows";
import { NativeWindow } from "./native-window";

interface MockWindow extends NativeWindow {
  calls: string[];
  fire(type: string, ev?: Record<string, unknown>): void;
}

let nextHandle = 100;

function mockWindow(handle = nextHandle++): MockWindow {
  const calls: string[] = [];
  const listeners = new Map<string, Set<(e: any) => void>>();
  const w = Object.create(NativeWindow.prototype);
  Object.defineProperty(w, "windowHandle", { value: handle, writable: false });
  w.calls = calls;
  w.setCloseIntercept = (on: boolean) => calls.push(`setCloseIntercept(${on})`);
  w.setWindowVisible = (v: boolean) => calls.push(`setWindowVisible(${v})`);
  w.requestQuit = () => calls.push("requestQuit()");
  w.destroy = () => calls.push("destroy()");
  w.addEventListener = (type: string, fn: any) => {
    if (!listeners.has(type)) listeners.set(type, new Set());
    listeners.get(type)!.add(fn);
  };
  w.removeEventListener = (type: string, fn: any) => {
    listeners.get(type)?.delete(fn);
  };
  w.dispatchEvent = (ev: any) => {
    if (ev && typeof ev === "object" && ev.defaultPrevented === undefined) {
      ev.defaultPrevented = false;
      const orig = ev.preventDefault?.bind(ev);
      ev.preventDefault = () => { ev.defaultPrevented = true; orig?.(); };
    }
    listeners.get(ev.type)?.forEach((fn) => fn(ev));
    return true;
  };
  w.fire = (type: string, ev: Record<string, unknown> = {}) => w.dispatchEvent({ type, ...ev });
  w.close = () => {
    w.fire("close");
    w.destroy();
  };
  return w as MockWindow;
}

function mockAppWindow(handle?: number): AppWindow {
  return AppWindow.of(mockWindow(handle));
}

const tick = () => new Promise((r) => setTimeout(r, 0));

function managerHarness(managerOpts: Record<string, unknown> = {}) {
  const made: AppWindow[] = [];
  const quits: number[] = [];
  const manager = new DocumentWindowManager({
    hidePrimaryAnchor: false,
    createWindow: () => {
      const w = mockAppWindow();
      made.push(w);
      return w;
    },
    requestQuit: () => quits.push(1),
    ...managerOpts,
  });
  return { manager, made, quits };
}

describe("DocumentWindowManager", () => {
  it("opens secondary document windows and arms their close intercept", () => {
    const { manager, made } = managerHarness();
    const win = manager.open({ title: "Doc", width: 640, height: 480 });
    expect(win).toBe(made[0]);
    expect(win.isPrimary).toBe(false);
    expect(manager.count).toBe(1);
    expect((win.native as MockWindow).calls).toContain("setCloseIntercept(true)");
  });

  it("hides the primary anchor by default", () => {
    const primaryNative = mockWindow(0);
    const primary = AppWindow.of(primaryNative);
    const registry = (NativeWindow as any).byHandle as Map<number, NativeWindow>;
    registry.set(0, primaryNative);
    try {
      new DocumentWindowManager({
        createWindow: () => mockAppWindow(),
        requestQuit: () => {},
      });
      expect(primaryNative.calls).toContain("setWindowVisible(false)");
      expect(primary.isPrimary).toBe(true);
    } finally {
      registry.delete(0);
    }
  });

  it("hides a late-arriving primary anchor when the first document opens", () => {
    const registry = (NativeWindow as any).byHandle as Map<number, NativeWindow>;
    const { manager } = managerHarness({ hidePrimaryAnchor: true }); // constructed before host boot registers the primary
    const primaryNative = mockWindow(0);
    registry.set(0, primaryNative);
    try {
      expect(primaryNative.calls).not.toContain("setWindowVisible(false)");
      manager.open({ title: "Doc", width: 100, height: 100 });
      expect(primaryNative.calls).toContain("setWindowVisible(false)");
    } finally {
      registry.delete(0);
    }
  });

  it("rejects the primary as a document window", () => {
    const { manager } = managerHarness();
    const primary = mockAppWindow(0);
    expect(() => manager.adopt(primary)).toThrow(/secondary/);
  });

  it("closing one of several documents does not quit", async () => {
    const { manager, quits } = managerHarness();
    const a = manager.open({ title: "A", width: 100, height: 100 });
    const b = manager.open({ title: "B", width: 100, height: 100 });
    manager.requestClose(a);
    await tick();
    expect(manager.list().map((w) => w.id)).toEqual([b.id]);
    expect(quits).toEqual([]);
  });

  it("closing the final document requests the normal process quit path", async () => {
    const { manager, quits } = managerHarness();
    const win = manager.open({ title: "Only", width: 100, height: 100 });
    const closed: number[] = [];
    let last = 0;
    manager.onWindowClosed((w) => closed.push(w.id));
    manager.onLastWindowClosed(() => last++);
    manager.requestClose(win);
    await tick();
    expect(manager.count).toBe(0);
    expect(closed).toEqual([win.id]);
    expect(last).toBe(1);
    expect(quits).toEqual([1]);
  });

  it("a false close verdict vetoes and keeps the document", async () => {
    const { manager, quits } = managerHarness();
    const win = manager.open({
      title: "Unsaved", width: 100, height: 100,
      onCloseRequest: () => false,
    });
    manager.requestClose(win);
    await tick();
    expect(manager.count).toBe(1);
    expect(quits).toEqual([]);
  });

  it("an async true verdict closes after the promise settles", async () => {
    const { manager, quits } = managerHarness();
    const win = manager.open({
      title: "Saved", width: 100, height: 100,
      onCloseRequest: async () => true,
    });
    manager.requestClose(win);
    await tick();
    expect(manager.count).toBe(0);
    expect(quits).toEqual([1]);
  });

  it("direct window closes follow the same last-document lifecycle", () => {
    const { manager, quits } = managerHarness();
    const win = manager.open({ title: "Direct", width: 100, height: 100 });
    win.close();
    expect(manager.count).toBe(0);
    expect(quits).toEqual([1]);
  });

  it("quitOnLastWindow false keeps the process alive with no documents", async () => {
    const { manager, quits } = managerHarness({ quitOnLastWindow: false });
    const win = manager.open({ title: "Mac-ish", width: 100, height: 100 });
    manager.requestClose(win);
    await tick();
    expect(manager.count).toBe(0);
    expect(quits).toEqual([]);
  });
});
