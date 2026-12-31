import { InputBufferReader, InputBufferWriter, InputChannel, KEY } from "../sab/app-input";
import { ActionInputBufferWriter, ActionInputFrameReader, ActionInputPlayerRouter, InputBindingCapture, actionFrameFromInputState, emptyActionInputFrame, mergeControllerSnapshot } from "./action-input";
import { InputState } from "./state";

describe("ActionInputFrameReader", () => {
  it("reads canonical app-input levels and sequence-gates transient wheel/mouse deltas", () => {
    const sab = InputChannel.allocate();
    const writer = new InputBufferWriter(sab);
    writer.init();
    writer.setPlayerCount(1);
    writer.setKey(0, KEY.W, true);
    writer.setMouseButton(0, 0, true);
    writer.setControllerAxis(0, 0, 0.75);
    writer.setControllerButton(0, 0, true);
    writer.setControllerButton(0, 35, true);
    writer.setMouseDelta(0, 4, -2);
    writer.setWheel(0, 1);
    writer.incrementSequence();

    const reader = new ActionInputFrameReader(new InputBufferReader(sab));
    const first = reader.read(0);
    expect(first.keys.has(KEY.W)).toBe(true);
    expect(first.mouseButtons.has(0)).toBe(true);
    expect(first.controllerButtons.has(0)).toBe(true);
    expect(first.controllerButtons.has(35)).toBe(true);
    expect(first.controllerAxes[0]).toBeCloseTo(0.75);
    expect(first.mouseDx).toBe(4);
    expect(first.mouseDy).toBe(-2);
    expect(first.wheel).toBe(1);

    const second = reader.read(0);
    expect(second.keys.has(KEY.W)).toBe(true);
    expect(second.mouseDx).toBe(0);
    expect(second.mouseDy).toBe(0);
    expect(second.wheel).toBe(0);
  });
});


describe("ActionInputBufferWriter", () => {
  it("clears stale levels left by a previous writer instance", () => {
    const sab = InputChannel.allocate();
    const raw = new InputBufferWriter(sab);
    raw.init();
    raw.setKey(0, KEY.W, true);
    raw.setControllerButton(0, 63, true);

    const writer = new ActionInputBufferWriter(raw, 0);
    writer.write(emptyActionInputFrame(), false);

    const reader = new InputBufferReader(sab);
    expect(reader.isKeyDown(0, KEY.W)).toBe(false);
    expect(reader.isControllerButtonDown(0, 63)).toBe(false);
  });

  it("owns the canonical raw-input fields and clears released levels", () => {
    const sab = InputChannel.allocate();
    const rawWriter = new InputBufferWriter(sab);
    rawWriter.init();
    rawWriter.setPlayerCount(1);
    const writer = new ActionInputBufferWriter(rawWriter, 0);
    const reader = new InputBufferReader(sab);

    writer.write({
      ...emptyActionInputFrame(),
      keys: new Set([KEY.W]),
      mouseButtons: new Set([0]),
      controllerButtons: new Set([35]),
      controllerAxes: [0.5, 0, 0, 0, 0, 0, 0, 0],
      mouseX: 12,
      mouseY: 34,
      mouseDx: 1,
      mouseDy: 2,
      wheel: -1,
    });
    expect(reader.isKeyDown(0, KEY.W)).toBe(true);
    expect(reader.isMouseDown(0, 0)).toBe(true);
    expect(reader.isControllerButtonDown(0, 35)).toBe(true);
    expect(reader.getControllerAxis(0, 0)).toBe(0.5);
    expect(reader.getMousePos(0)).toEqual({ x: 12, y: 34 });
    expect(reader.getWheel(0)).toBe(-1);

    writer.write({
      ...emptyActionInputFrame(),
      keys: new Set([KEY.A]),
    });
    expect(reader.isKeyDown(0, KEY.W)).toBe(false);
    expect(reader.isKeyDown(0, KEY.A)).toBe(true);
    expect(reader.isMouseDown(0, 0)).toBe(false);
    expect(reader.isControllerButtonDown(0, 35)).toBe(false);
    expect(reader.getControllerAxis(0, 0)).toBe(0);
  });
});


describe("ActionInputPlayerRouter", () => {
  it("routes keyboard/mouse and controller ownership into independent player slots", () => {
    const sab = InputChannel.allocate();
    const rawWriter = new InputBufferWriter(sab);
    rawWriter.init();
    rawWriter.setPlayerCount(2);
    const router = new ActionInputPlayerRouter(rawWriter, 2);
    router.setAssignment(0, { keyboardMouse: true, controllerSlot: 2 });
    router.setAssignment(1, { controllerSlot: 3 });

    const dom = emptyActionInputFrame();
    const keyboardFrame = {
      ...dom,
      keys: new Set([KEY.W]),
      mouseButtons: new Set([0]),
      mouseX: 5,
      mouseY: 6,
      wheel: 1,
    };
    router.write(keyboardFrame, (slot) => slot === 2
      ? { buttonsLo: 1, buttonsHi: 0, axes: [0.5, 0, 0, 0, 0, 0, 0, 0] }
      : { buttonsLo: 0, buttonsHi: 1, axes: [0, -0.5, 0, 0, 0, 0, 0, 0] });

    const reader = new InputBufferReader(sab);
    expect(reader.isKeyDown(0, KEY.W)).toBe(true);
    expect(reader.isMouseDown(0, 0)).toBe(true);
    expect(reader.isControllerButtonDown(0, 0)).toBe(true);
    expect(reader.getControllerAxis(0, 0)).toBeCloseTo(0.5);
    expect(reader.getMousePos(0)).toEqual({ x: 5, y: 6 });

    expect(reader.isKeyDown(1, KEY.W)).toBe(false);
    expect(reader.isMouseDown(1, 0)).toBe(false);
    expect(reader.isControllerButtonDown(1, 0)).toBe(false);
    expect(reader.isControllerButtonDown(1, 32)).toBe(true);
    expect(reader.getControllerAxis(1, 1)).toBeCloseTo(-0.5);
  });

  it("filters keyboard keys for split-keyboard local multiplayer", () => {
    const sab = InputChannel.allocate();
    const rawWriter = new InputBufferWriter(sab);
    rawWriter.init();
    rawWriter.setPlayerCount(2);
    const router = new ActionInputPlayerRouter(rawWriter, 2);
    router.setAssignment(0, { keyboard: true, keyboardKeys: [KEY.W, KEY.A, KEY.S, KEY.D] });
    router.setAssignment(1, { keyboard: true, keyboardKeys: [KEY.UP, KEY.DOWN, KEY.LEFT, KEY.RIGHT] });

    const frame = { ...emptyActionInputFrame(), keys: new Set([KEY.W, KEY.UP]) };
    router.write(frame, () => null);

    const reader = new InputBufferReader(sab);
    expect(reader.isKeyDown(0, KEY.W)).toBe(true);
    expect(reader.isKeyDown(0, KEY.UP)).toBe(false);
    expect(reader.isKeyDown(1, KEY.W)).toBe(false);
    expect(reader.isKeyDown(1, KEY.UP)).toBe(true);
  });
});

describe("input frame adapters", () => {
  it("copies InputState into a transport-neutral frame", () => {
    const state = new InputState();
    state.keyDown(KEY.A);
    state.mouseDown(2);
    state.mouseMove(10, 20, 3, 4);
    state.wheel(-1);
    state.controllerButtons.add(1);
    state.controllerAxes[0] = -0.5;

    const frame = actionFrameFromInputState(state);
    expect(frame.keys.has(KEY.A)).toBe(true);
    expect(frame.mouseButtons.has(2)).toBe(true);
    expect(frame.controllerButtons.has(1)).toBe(true);
    expect(frame.controllerAxes[0]).toBe(-0.5);
    expect(frame.mouseDx).toBe(3);
    expect(frame.wheel).toBe(-1);
  });

  it("merges a controller snapshot without mutating the base frame", () => {
    const base = emptyActionInputFrame();
    const merged = mergeControllerSnapshot(base, { buttonsLo: 1 << 2, buttonsHi: 1 << 3, axes: [0.25, 0, 0, 0, 0, 0, 0, 0] });
    expect(merged.controllerButtons.has(2)).toBe(true);
    expect(merged.controllerButtons.has(35)).toBe(true);
    expect(merged.controllerAxes[0]).toBe(0.25);
    expect(base.controllerButtons.size).toBe(0);
  });
});

describe("InputBindingCapture", () => {
  it("captures a newly pressed key after establishing a baseline", () => {
    const capture = new InputBindingCapture();
    capture.start();
    expect(capture.update(emptyActionInputFrame())).toBeNull();
    const result = capture.update({
      ...emptyActionInputFrame(),
      keys: new Set([KEY.E]),
    });
    expect(result).toEqual({ type: "digital", control: { type: "key", code: KEY.E } });
    expect(capture.active).toBe(false);
  });

  it("ignores keys that were already held when capture started", () => {
    const capture = new InputBindingCapture();
    capture.start();
    capture.update({ ...emptyActionInputFrame(), keys: new Set([KEY.E]) });
    expect(capture.update({ ...emptyActionInputFrame(), keys: new Set([KEY.E]) })).toBeNull();
    expect(capture.active).toBe(true);
  });

  it("captures controller axis crossings as both axis source and digital control", () => {
    const capture = new InputBindingCapture({ axisThreshold: 0.4 });
    capture.start();
    capture.update(emptyActionInputFrame());
    const axes = [0, 0, -0.7, 0, 0, 0, 0, 0];
    const result = capture.update({ ...emptyActionInputFrame(), controllerAxes: axes });
    expect(result?.type).toBe("axis");
    if (result?.type !== "axis") throw new Error("expected axis capture");
    expect(result.source).toEqual({ type: "controllerAxis", axis: 2 });
    expect(result.control).toEqual({ type: "controllerAxis", axis: 2, direction: -1, threshold: 0.4 });
  });

  it("can capture whole-stick sources for axis2 rebinding", () => {
    const capture = new InputBindingCapture({ axis2: true });
    capture.start();
    capture.update(emptyActionInputFrame());
    const axes = [0, 0, 0.75, 0, 0, 0, 0, 0];
    const result = capture.update({ ...emptyActionInputFrame(), controllerAxes: axes });
    expect(result?.type).toBe("axis");
    if (result?.type !== "axis") throw new Error("expected axis capture");
    expect(result.source).toEqual({ type: "controllerStick", xAxis: 2, yAxis: 3 });
  });

  it("captures wheel motion when enabled", () => {
    const capture = new InputBindingCapture();
    capture.start();
    capture.update(emptyActionInputFrame());
    const result = capture.update({ ...emptyActionInputFrame(), wheel: 1 });
    expect(result?.type).toBe("axis");
    if (result?.type !== "axis") throw new Error("expected wheel capture");
    expect(result.source).toEqual({ type: "wheel" });
  });
});
