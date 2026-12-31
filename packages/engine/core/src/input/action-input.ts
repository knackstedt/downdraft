// ============================================================================
// action-input — transport-neutral raw input frames, SAB adapters, and the
// binding-capture primitive used by headless rebinding UIs.
// ============================================================================

import type { InputBufferReader, InputBufferWriter } from "../sab/app-input";
import type { AxisSource, Axis2Source, DigitalControl } from "./action-map";
import type { ControllerSnapshot } from "./local-player-manager";
import type { InputState } from "./state";

/** One fixed-tick raw input sample for one player. Transient fields
 *  (`mouseDx`/`mouseDy`/`wheel`) must already be tick-gated by the transport
 *  adapter — the evaluator treats nonzero values as belonging to this tick. */
export interface ActionInputFrame {
  keys: ReadonlySet<number>;
  mouseButtons: ReadonlySet<number>;
  /** W3C-standard controller button indices. */
  controllerButtons: ReadonlySet<number>;
  /** lx ly rx ry lt rt dpadX dpadY. */
  controllerAxes: readonly number[];
  mouseX: number;
  mouseY: number;
  mouseDx: number;
  mouseDy: number;
  wheel: number;
}

export function emptyActionInputFrame(): ActionInputFrame {
  return {
    keys: new Set(),
    mouseButtons: new Set(),
    controllerButtons: new Set(),
    controllerAxes: [0, 0, 0, 0, 0, 0, 0, 0],
    mouseX: 0,
    mouseY: 0,
    mouseDx: 0,
    mouseDy: 0,
    wheel: 0,
  };
}

export function cloneActionInputFrame(frame: ActionInputFrame): ActionInputFrame {
  return {
    keys: new Set(frame.keys),
    mouseButtons: new Set(frame.mouseButtons),
    controllerButtons: new Set(frame.controllerButtons),
    controllerAxes: Array.from({ length: 8 }, (_, i) => frame.controllerAxes[i] ?? 0),
    mouseX: frame.mouseX,
    mouseY: frame.mouseY,
    mouseDx: frame.mouseDx,
    mouseDy: frame.mouseDy,
    wheel: frame.wheel,
  };
}

/** Renderer-side adapter for capture/UI mirroring from the DOM input state. */
export function actionFrameFromInputState(state: InputState): ActionInputFrame {
  return {
    keys: new Set(state.keys),
    mouseButtons: new Set(state.mouseButtons),
    controllerButtons: new Set(state.controllerButtons),
    controllerAxes: Array.from({ length: 8 }, (_, i) => state.controllerAxes[i] ?? 0),
    mouseX: state.mouseX,
    mouseY: state.mouseY,
    mouseDx: state.mouseDeltaX,
    mouseDy: state.mouseDeltaY,
    wheel: state.wheelDelta,
  };
}

/** Overlay a normalized controller snapshot onto a frame. Useful when the
 *  renderer samples ControllerSource separately from DOM keyboard/mouse. */
export function mergeControllerSnapshot(frame: ActionInputFrame, snapshot: ControllerSnapshot | null): ActionInputFrame {
  if (!snapshot) return frame;
  const buttons = new Set(frame.controllerButtons);
  for (let b = 0; b < 32; b++) {
    if ((snapshot.buttonsLo & (1 << b)) !== 0) buttons.add(b);
    if ((snapshot.buttonsHi & (1 << b)) !== 0) buttons.add(32 + b);
  }
  return {
    ...frame,
    controllerButtons: buttons,
    controllerAxes: Array.from({ length: 8 }, (_, i) => snapshot.axes[i] ?? 0),
  };
}

/** Sim-side adapter over the canonical per-player `app-input` channel. It
 *  copies levels each tick and sequence-gates transient wheel/mouse deltas
 *  without writing back into the single-writer input region. */
export class ActionInputFrameReader {
  private reader: InputBufferReader;
  private lastTransientSeq = Array.from({ length: 4 }, () => -1);

  constructor(reader: InputBufferReader) {
    this.reader = reader;
  }

  read(playerIdx: number): ActionInputFrame {
    const keys = new Set<number>();
    for (let code = 0; code < 256; code++) {
      if (this.reader.isKeyDown(playerIdx, code)) keys.add(code);
    }
    const mouseButtons = new Set<number>();
    for (let button = 0; button < 32; button++) {
      if (this.reader.isMouseDown(playerIdx, button)) mouseButtons.add(button);
    }
    const controllerButtons = new Set<number>();
    for (let button = 0; button < 64; button++) {
      if (this.reader.isControllerButtonDown(playerIdx, button)) controllerButtons.add(button);
    }
    const controllerAxes = Array.from({ length: 8 }, (_, i) => this.reader.getControllerAxis(playerIdx, i));

    const seq = this.reader.getSequence();
    let mouseDx = 0;
    let mouseDy = 0;
    let wheel = 0;
    if (seq !== this.lastTransientSeq[playerIdx]) {
      this.lastTransientSeq[playerIdx] = seq;
      const md = this.reader.getMouseDelta(playerIdx);
      mouseDx = md.dx;
      mouseDy = md.dy;
      wheel = this.reader.getWheel(playerIdx);
    }

    const pos = this.reader.getMousePos(playerIdx);
    return {
      keys,
      mouseButtons,
      controllerButtons,
      controllerAxes,
      mouseX: pos.x,
      mouseY: pos.y,
      mouseDx,
      mouseDy,
      wheel,
    };
  }
}

/** Ownership helper for the canonical renderer → sim raw-input path. It
 *  diffs key/button sets so persistent bitfields are cleared correctly, while
 *  writing axes, mouse position, and tick transients each frame. Use one
 *  writer per player; do not mix it with ad-hoc writes to the same fields. */
export class ActionInputBufferWriter {
  private writer: InputBufferWriter;
  private playerIdx: number;
  private previous: ActionInputFrame | null = null;

  constructor(writer: InputBufferWriter, playerIdx = 0) {
    this.writer = writer;
    this.playerIdx = playerIdx;
  }

  write(frame: ActionInputFrame, bumpSequence = true): void {
    const prev = this.previous ?? emptyActionInputFrame();
    const writeSet = (
      current: ReadonlySet<number>,
      before: ReadonlySet<number>,
      set: (value: number, down: boolean) => void,
    ) => {
      for (const value of current.values()) {
        if (!before.has(value)) set(value, true);
      }
      for (const value of before.values()) {
        if (!current.has(value)) set(value, false);
      }
    };

    if (this.previous) {
      writeSet(frame.keys, prev.keys, (key, down) => this.writer.setKey(this.playerIdx, key, down));
      writeSet(frame.mouseButtons, prev.mouseButtons, (button, down) => this.writer.setMouseButton(this.playerIdx, button, down));
      writeSet(frame.controllerButtons, prev.controllerButtons, (button, down) => this.writer.setControllerButton(this.playerIdx, button, down));
    } else {
      // First write after construction/HMR: bits set by a previous writer
      // instance are otherwise invisible to the diff and could remain stuck.
      for (let key = 0; key < 256; key++) this.writer.setKey(this.playerIdx, key, frame.keys.has(key));
      for (let button = 0; button < 32; button++) this.writer.setMouseButton(this.playerIdx, button, frame.mouseButtons.has(button));
      for (let button = 0; button < 64; button++) this.writer.setControllerButton(this.playerIdx, button, frame.controllerButtons.has(button));
    }
    this.writer.setMousePos(this.playerIdx, frame.mouseX, frame.mouseY);
    this.writer.setMouseDelta(this.playerIdx, frame.mouseDx, frame.mouseDy);
    this.writer.setWheel(this.playerIdx, frame.wheel);
    for (let axis = 0; axis < 8; axis++) {
      this.writer.setControllerAxis(this.playerIdx, axis, frame.controllerAxes[axis] ?? 0);
    }
    if (bumpSequence) this.writer.incrementSequence();
    this.previous = cloneActionInputFrame(frame);
  }

  /** Release every level this writer has written. Transients are zeroed. */
  clear(bumpSequence = true): void {
    this.write(emptyActionInputFrame(), bumpSequence);
  }
}

export interface ActionPlayerAssignment {
  /** Route both keyboard and mouse portions of the renderer frame. */
  keyboardMouse?: boolean;
  /** Route keyboard keys independently of mouse state. */
  keyboard?: boolean;
  /** Route mouse buttons/position/delta/wheel independently of keyboard. */
  mouse?: boolean;
  /** Optional key-code allowlist for split-keyboard local multiplayer. */
  keyboardKeys?: readonly number[];
  /** Optional mouse-button allowlist. */
  mouseButtons?: readonly number[];
  /** Route this controller-device slot's buttons/axes to this player. */
  controllerSlot?: number | null;
}

/**
 * Renderer-side local-player ownership router for the canonical input channel.
 * Assignments are explicit and per player; a player may own keyboard/mouse,
 * a controller, or both. The router produces one complete frame per player
 * and bumps the input sequence once after all slots are written.
 */
export class ActionInputPlayerRouter {
  private writer: InputBufferWriter;
  private writers: ActionInputBufferWriter[];
  private assignments: ActionPlayerAssignment[];

  constructor(writer: InputBufferWriter, playerCount = 1) {
    this.writer = writer;
    this.writers = Array.from({ length: playerCount }, (_, player) => new ActionInputBufferWriter(writer, player));
    this.assignments = Array.from({ length: playerCount }, () => ({}));
  }

  get playerCount(): number {
    return this.writers.length;
  }

  setAssignment(player: number, assignment: ActionPlayerAssignment): void {
    if (player < 0 || player >= this.assignments.length) return;
    this.assignments[player] = { ...assignment };
  }

  getAssignment(player: number): ActionPlayerAssignment {
    return { ...this.assignments[player] };
  }

  /**
   * Write all assigned players. `keyboardMouseFrame` supplies only the
   * keyboard/mouse portions for players marked `keyboardMouse`; controller
   * state is pulled through `readController` for each assigned slot.
   */
  write(
    keyboardMouseFrame: ActionInputFrame,
    readController: (slot: number) => ControllerSnapshot | null,
    bumpSequence = true,
  ): void {
    for (let player = 0; player < this.writers.length; player++) {
      const assignment = this.assignments[player] ?? {};
      let out = emptyActionInputFrame();
      const useKeyboard = Boolean(assignment.keyboardMouse || assignment.keyboard);
      const useMouse = Boolean(assignment.keyboardMouse || assignment.mouse);
      if (useKeyboard || useMouse) {
        const keyFilter = assignment.keyboardKeys ? new Set(assignment.keyboardKeys) : null;
        const buttonFilter = assignment.mouseButtons ? new Set(assignment.mouseButtons) : null;
        out = {
          ...out,
          keys: useKeyboard
            ? new Set([...keyboardMouseFrame.keys.values()].filter((key) => !keyFilter || keyFilter.has(key)))
            : out.keys,
          mouseButtons: useMouse
            ? new Set([...keyboardMouseFrame.mouseButtons.values()].filter((button) => !buttonFilter || buttonFilter.has(button)))
            : out.mouseButtons,
          mouseX: useMouse ? keyboardMouseFrame.mouseX : out.mouseX,
          mouseY: useMouse ? keyboardMouseFrame.mouseY : out.mouseY,
          mouseDx: useMouse ? keyboardMouseFrame.mouseDx : out.mouseDx,
          mouseDy: useMouse ? keyboardMouseFrame.mouseDy : out.mouseDy,
          wheel: useMouse ? keyboardMouseFrame.wheel : out.wheel,
        };
      }
      if (assignment.controllerSlot !== undefined && assignment.controllerSlot !== null) {
        out = mergeControllerSnapshot(out, readController(assignment.controllerSlot));
      }
      this.writers[player].write(out, false);
    }
    if (bumpSequence) this.writer.incrementSequence();
  }

  clear(player: number, bumpSequence = true): void {
    this.writers[player]?.clear(false);
    if (bumpSequence) this.writer.incrementSequence();
  }
}

// ── Binding capture ───────────────────────────────────────────────────────

export type CapturedInput =
  | { type: "digital"; control: DigitalControl }
  | {
      type: "axis";
      /** Axis source suitable for an axis or axis2 action. */
      source: Extract<AxisSource, { type: "controllerAxis" | "mouseDelta" | "wheel" }> | Axis2Source;
      /** Equivalent digital control for button-style bindings/display. */
      control: DigitalControl;
      value: number;
    };

export interface BindingCaptureOptions {
  /** Axis deflection required to capture. Default 0.5. */
  axisThreshold?: number;
  /** Capture mouse-wheel motion as an axis/digital control. Default true. */
  wheel?: boolean;
  /** Capture mouse movement as mouseDelta controls. Default false because
   *  incidental pointer motion makes capture noisy. */
  mouseMotion?: boolean;
  /** Prefer whole-vector stick/mouseDelta sources over scalar directions. */
  axis2?: boolean;
}

/**
 * Headless capture primitive for rebind screens. Feed it renderer-rate input
 * frames; it returns the first newly pressed digital control or the first
 * axis crossing the capture threshold. The UI owns presentation, conflict
 * confirmation, and writing the returned control into the action definition.
 */
export class InputBindingCapture {
  private opts: Required<BindingCaptureOptions>;
  private previous: ActionInputFrame | null = null;
  private capturing = false;

  constructor(opts: BindingCaptureOptions = {}) {
    this.opts = {
      axisThreshold: opts.axisThreshold ?? 0.5,
      wheel: opts.wheel ?? true,
      mouseMotion: opts.mouseMotion ?? false,
      axis2: opts.axis2 ?? false,
    };
  }

  start(): void {
    this.previous = null;
    this.capturing = true;
  }

  cancel(): void {
    this.previous = null;
    this.capturing = false;
  }

  get active(): boolean {
    return this.capturing;
  }

  update(frame: ActionInputFrame): CapturedInput | null {
    if (!this.capturing) return null;
    const prev = this.previous;
    this.previous = cloneActionInputFrame(frame);
    if (!prev) return null;

    // Prefer explicit buttons/keys over noisy analog motion.
    for (const code of frame.keys.values()) {
      if (!prev.keys.has(code)) {
        this.capturing = false;
        return { type: "digital", control: { type: "key", code } };
      }
    }
    for (const button of frame.mouseButtons.values()) {
      if (!prev.mouseButtons.has(button)) {
        this.capturing = false;
        return { type: "digital", control: { type: "mouseButton", button } };
      }
    }
    for (const button of frame.controllerButtons.values()) {
      if (!prev.controllerButtons.has(button)) {
        this.capturing = false;
        return { type: "digital", control: { type: "controllerButton", button } };
      }
    }

    const t = this.opts.axisThreshold;
    for (let axis = 0; axis < 8; axis++) {
      const now = frame.controllerAxes[axis] ?? 0;
      const before = prev.controllerAxes[axis] ?? 0;
      if (Math.abs(now) >= t && Math.abs(before) < t) {
        const direction = now >= 0 ? 1 as const : -1 as const;
        this.capturing = false;
        const stick = axis <= 1 ? { xAxis: 0, yAxis: 1 } : { xAxis: 2, yAxis: 3 };
        return {
          type: "axis",
          source: this.opts.axis2 && axis <= 3
            ? { type: "controllerStick", ...stick }
            : { type: "controllerAxis", axis },
          control: { type: "controllerAxis", axis, direction, threshold: t },
          value: now,
        };
      }
    }

    if (this.opts.wheel && frame.wheel !== 0 && prev.wheel === 0) {
      const direction = frame.wheel > 0 ? 1 as const : -1 as const;
      this.capturing = false;
      return {
        type: "axis",
        source: { type: "wheel" },
        control: { type: "wheel", direction, threshold: t },
        value: frame.wheel,
      };
    }

    if (this.opts.mouseMotion) {
      const pairs = [
        ["x", frame.mouseDx, prev.mouseDx],
        ["y", frame.mouseDy, prev.mouseDy],
      ] as const;
      for (let i = 0; i < pairs.length; i++) {
        const [axis, now, before] = pairs[i];
        if (Math.abs(now) >= t && Math.abs(before) < t) {
          const direction = now >= 0 ? 1 as const : -1 as const;
          this.capturing = false;
          return {
            type: "axis",
            source: this.opts.axis2 ? { type: "mouseDelta" } : { type: "mouseDelta", axis },
            control: { type: "mouseDelta", axis, direction, threshold: t },
            value: now,
          };
        }
      }
    }

    return null;
  }
}
