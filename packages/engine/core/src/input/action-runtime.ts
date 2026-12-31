// ============================================================================
// action-runtime — deterministic fixed-timestep action-map evaluator.
//
// The runtime is transport independent. In the canonical architecture it
// lives in the sim worker, receives replicated definition/context commands,
// and consumes raw per-player input frames each tick. Renderer code may use
// the same evaluator as a mirror for prompts/UI, but gameplay reads should
// come from the sim instance.
// ============================================================================

import {
    ACTION_MAP_VERSION,
    parseActionMapDefinition,
    validateActionMapDefinition,
    detectBindingConflicts,
    type ActionDefinition,
    type ActionMapDefinition,
    type Axis2Binding,
    type Axis2Source,
    type AxisBinding,
    type AxisSource,
    type DigitalActionDefinition,
    type DigitalBinding,
    type DigitalControl,
    type DigitalTrigger,
    digitalControlEquals,
} from "./action-map";
import { cloneActionInputFrame, emptyActionInputFrame, type ActionInputFrame } from "./action-input";

export interface DigitalActionState {
  /** Continuous trigger level. Momentary gestures are active only on their
   *  recognition tick; hold/down remain active until release. */
  active: boolean;
  /** One-tick recognition event. For a released trigger this is the release
   *  recognition tick; for tap/double-tap/sequence it is gesture completion. */
  triggered: boolean;
  /** One-tick active → inactive transition. */
  released: boolean;
}

export interface ActionSnapshot {
  digital: Record<string, DigitalActionState>;
  axis: Record<string, number>;
  axis2: Record<string, { x: number; y: number }>;
}

export interface ActionMapRuntimeCapture {
  version: 1;
  definition: ActionMapDefinition;
  players: Record<string, {
    contexts: string[];
    time: number;
    previousFrame: {
      keys: number[];
      mouseButtons: number[];
      controllerButtons: number[];
      controllerAxes: number[];
      mouseX: number;
      mouseY: number;
      mouseDx: number;
      mouseDy: number;
      wheel: number;
    } | null;
    digitalBindings: Record<string, ActionDigitalBindingState[]>;
    outputs: ActionSnapshot;
  }>;
}

export interface ActionDigitalBindingState {
  /** Set after a definition/context reset: adopt the current composite level
   *  as the baseline so merely entering a context does not manufacture a
   *  press edge for a control the player was already holding. */
  primeOnNext: boolean;
  rawDown: boolean;
  pressStartedAt: number;
  holdFired: boolean;
  awaitingSecondUntil: number;
  sequenceIndex: number;
  sequenceElapsed: number;
  sequenceTotal: number;
  active: boolean;
}

interface PlayerRuntimeState {
  contexts: string[];
  time: number;
  previousFrame: ActionInputFrame | null;
  digitalBindings: Map<string, ActionDigitalBindingState[]>;
  outputs: ActionSnapshot;
}

function freshDigitalBindingState(): ActionDigitalBindingState {
  return {
    primeOnNext: false,
    rawDown: false,
    pressStartedAt: -1,
    holdFired: false,
    awaitingSecondUntil: -1,
    sequenceIndex: 0,
    sequenceElapsed: 0,
    sequenceTotal: 0,
    active: false,
  };
}

function freshOutputs(def: ActionMapDefinition): ActionSnapshot {
  const out: ActionSnapshot = { digital: {}, axis: {}, axis2: {} };
  def.actions.forEach((action) => {
    if (action.kind === "digital") out.digital[action.name] = { active: false, triggered: false, released: false };
    else if (action.kind === "axis") out.axis[action.name] = 0;
    else out.axis2[action.name] = { x: 0, y: 0 };
  });
  return out;
}

function axisDirectionValue(v: number, direction: -1 | 1 | undefined, threshold: number): boolean {
  return (direction ?? 1) > 0 ? v >= threshold : v <= -threshold;
}

export function isDigitalControlDown(control: DigitalControl, frame: ActionInputFrame): boolean {
  switch (control.type) {
    case "key": return frame.keys.has(control.code);
    case "mouseButton": return frame.mouseButtons.has(control.button);
    case "controllerButton": return frame.controllerButtons.has(control.button);
    case "controllerAxis": {
      const threshold = control.threshold ?? 0.5;
      return axisDirectionValue(frame.controllerAxes[control.axis] ?? 0, control.direction, threshold);
    }
    case "mouseDelta": {
      const threshold = control.threshold ?? 0.5;
      const v = control.axis === "x" ? frame.mouseDx : frame.mouseDy;
      return axisDirectionValue(v, control.direction, threshold);
    }
    case "wheel": {
      const threshold = control.threshold ?? 0.5;
      return axisDirectionValue(frame.wheel, control.direction, threshold);
    }
  }
}

function isDigitalControlPressed(control: DigitalControl, frame: ActionInputFrame, previous: ActionInputFrame): boolean {
  return isDigitalControlDown(control, frame) && !isDigitalControlDown(control, previous);
}

function axisSourceValue(source: AxisSource, frame: ActionInputFrame): number {
  switch (source.type) {
    case "controllerAxis": return frame.controllerAxes[source.axis] ?? 0;
    case "mouseDelta": return source.axis === "x" ? frame.mouseDx : frame.mouseDy;
    case "wheel": return frame.wheel;
    case "digitalPair": {
      const neg = isDigitalControlDown(source.negative, frame) ? 1 : 0;
      const pos = isDigitalControlDown(source.positive, frame) ? 1 : 0;
      return pos - neg;
    }
  }
}

function axis2SourceValue(source: Axis2Source, frame: ActionInputFrame): { x: number; y: number } {
  switch (source.type) {
    case "controllerStick": return {
      x: frame.controllerAxes[source.xAxis] ?? 0,
      y: frame.controllerAxes[source.yAxis] ?? 0,
    };
    case "mouseDelta": return { x: frame.mouseDx, y: frame.mouseDy };
    case "digitalPad": return {
      x: (isDigitalControlDown(source.right, frame) ? 1 : 0) - (isDigitalControlDown(source.left, frame) ? 1 : 0),
      y: (isDigitalControlDown(source.down, frame) ? 1 : 0) - (isDigitalControlDown(source.up, frame) ? 1 : 0),
    };
  }
}

function applyDeadzone(v: number, deadzone = 0): number {
  const a = Math.abs(v);
  if (a <= deadzone) return 0;
  if (deadzone <= 0) return v;
  const scaled = (a - deadzone) / Math.max(1e-6, 1 - deadzone);
  return Math.sign(v) * Math.min(1, scaled);
}

function processAxisValue(v: number, binding: AxisBinding | Axis2Binding): number {
  let out = applyDeadzone(v, binding.deadzone ?? 0);
  if (binding.invert) out = -out;
  out *= binding.scale ?? 1;
  if (binding.clamp !== false) out = Math.max(-1, Math.min(1, out));
  return out;
}

function actionActiveInContexts(action: ActionDefinition, contexts: readonly string[]): boolean {
  if (!action.contexts?.length) return true;
  const active = new Set(contexts);
  return action.contexts.some((c) => active.has(c));
}

function triggerDefaults(trigger: DigitalTrigger | undefined): DigitalTrigger {
  return trigger ?? { kind: "down" };
}

function discretePressedExcept(frame: ActionInputFrame, previous: ActionInputFrame, expected: DigitalControl): boolean {
  const pressedIn = (now: ReadonlySet<number>, before: ReadonlySet<number>, make: (v: number) => DigitalControl): boolean => {
    for (const value of now.values()) {
      if (before.has(value)) continue;
      const c = make(value);
      if (!digitalControlEquals(c, expected)) return true;
    }
    return false;
  };
  return (
    pressedIn(frame.keys, previous.keys, (code) => ({ type: "key", code })) ||
    pressedIn(frame.mouseButtons, previous.mouseButtons, (button) => ({ type: "mouseButton", button })) ||
    pressedIn(frame.controllerButtons, previous.controllerButtons, (button) => ({ type: "controllerButton", button }))
  );
}

function evaluateButtonBinding(
  binding: Extract<DigitalBinding, { type: "button" }>,
  state: ActionDigitalBindingState,
  frame: ActionInputFrame,
  time: number,
): { triggered: boolean; active: boolean } {
  const raw = isDigitalControlDown(binding.control, frame) &&
    (binding.modifiers ?? []).every((m) => isDigitalControlDown(m, frame));
  const hadRaw = state.primeOnNext ? raw : state.rawDown;
  const rising = raw && !hadRaw;
  const falling = !raw && hadRaw;
  const trigger = triggerDefaults(binding.trigger);
  let triggered = false;
  let active = false;

  switch (trigger.kind) {
    case "down":
      active = raw;
      triggered = rising;
      break;
    case "pressed":
      active = rising;
      triggered = rising;
      break;
    case "released":
      active = falling;
      triggered = falling;
      break;
    case "tap": {
      const maxDuration = trigger.maxDuration ?? 0.25;
      if (rising) state.pressStartedAt = time;
      if (falling && state.pressStartedAt >= 0) {
        if (time - state.pressStartedAt <= maxDuration) {
          triggered = true;
          active = true;
        }
        state.pressStartedAt = -1;
      }
      break;
    }
    case "doubleTap": {
      const maxDuration = trigger.maxDuration ?? 0.25;
      const maxInterval = trigger.maxInterval ?? 0.3;
      if (rising) {
        state.pressStartedAt = time;
        if (state.awaitingSecondUntil >= 0 && time <= state.awaitingSecondUntil) {
          triggered = true;
          active = true;
          state.awaitingSecondUntil = -1;
        }
      }
      if (falling && state.pressStartedAt >= 0) {
        if (time - state.pressStartedAt <= maxDuration) {
          state.awaitingSecondUntil = time + maxInterval;
        }
        state.pressStartedAt = -1;
      }
      if (state.awaitingSecondUntil >= 0 && time > state.awaitingSecondUntil) {
        state.awaitingSecondUntil = -1;
      }
      break;
    }
    case "hold": {
      if (rising) {
        state.pressStartedAt = time;
        state.holdFired = false;
      }
      if (raw) {
        if (!state.holdFired && state.pressStartedAt >= 0 && time - state.pressStartedAt >= trigger.duration) {
          state.holdFired = true;
          triggered = true;
        }
        active = state.holdFired;
      }
      if (falling) {
        state.pressStartedAt = -1;
        state.holdFired = false;
      }
      break;
    }
  }

  state.primeOnNext = false;
  state.rawDown = raw;
  return { triggered, active };
}

function evaluateSequenceBinding(
  binding: Extract<DigitalBinding, { type: "sequence" }>,
  state: ActionDigitalBindingState,
  frame: ActionInputFrame,
  previous: ActionInputFrame,
  dt: number,
): { triggered: boolean; active: boolean } {
  const maxInterval = binding.maxInterval ?? 0.5;
  let completed = false;

  if (state.sequenceIndex === 0) {
    if (isDigitalControlPressed(binding.steps[0], frame, previous)) {
      state.sequenceIndex = 1;
      state.sequenceElapsed = 0;
      state.sequenceTotal = 0;
    }
  } else {
    state.sequenceElapsed += dt;
    state.sequenceTotal += dt;
    const expected = binding.steps[state.sequenceIndex];
    if (isDigitalControlPressed(expected, frame, previous)) {
      state.sequenceIndex++;
      state.sequenceElapsed = 0;
      if (state.sequenceIndex >= binding.steps.length) {
        completed = true;
        state.sequenceIndex = 0;
        state.sequenceElapsed = 0;
        state.sequenceTotal = 0;
      }
    } else if (
      state.sequenceElapsed > maxInterval ||
      (binding.timeout !== undefined && state.sequenceTotal > binding.timeout) ||
      discretePressedExcept(frame, previous, expected)
    ) {
      // A wrong discrete press cancels the partial sequence. When that same
      // press is the first step, restart immediately — otherwise its edge
      // would be consumed by the cancellation and the sequence could never
      // begin until the player released and pressed it again.
      state.sequenceIndex = 0;
      state.sequenceElapsed = 0;
      state.sequenceTotal = 0;
      if (isDigitalControlPressed(binding.steps[0], frame, previous)) {
        state.sequenceIndex = 1;
      }
    }
  }

  state.primeOnNext = false;
  state.rawDown = completed;
  return { triggered: completed, active: completed };
}

function evaluateDigitalBinding(
  binding: DigitalBinding,
  state: ActionDigitalBindingState,
  frame: ActionInputFrame,
  previous: ActionInputFrame,
  dt: number,
  time: number,
): { triggered: boolean; active: boolean } {
  if (binding.type === "sequence") return evaluateSequenceBinding(binding, state, frame, previous, dt);
  return evaluateButtonBinding(binding, state, frame, time);
}

// ── Replication commands ──────────────────────────────────────────────────

export const ACTION_MAP_COMMAND_TYPE = "dd-action-map" as const;

export type ActionMapCommand =
  | { type: typeof ACTION_MAP_COMMAND_TYPE; op: "replace"; definition: ActionMapDefinition }
  | { type: typeof ACTION_MAP_COMMAND_TYPE; op: "setActionBindings"; action: string; bindings: unknown[] }
  | { type: typeof ACTION_MAP_COMMAND_TYPE; op: "setContexts"; player: number; contexts: string[] }
  | { type: typeof ACTION_MAP_COMMAND_TYPE; op: "pushContext"; player: number; context: string }
  | { type: typeof ACTION_MAP_COMMAND_TYPE; op: "popContext"; player: number; context?: string }
  | { type: typeof ACTION_MAP_COMMAND_TYPE; op: "reset" };

export function isActionMapCommand(cmd: unknown): cmd is ActionMapCommand {
  return typeof cmd === "object" && cmd !== null && (cmd as { type?: unknown }).type === ACTION_MAP_COMMAND_TYPE;
}

export interface ActionMapCommandSink {
  sendCommand(cmd: unknown): void;
}

/** Renderer-side replication helper. Commands are queued worker-side and
 *  applied at the next fixed-tick boundary, keeping evaluation sim-canonical. */
export class ActionMapReplication {
  private sink: ActionMapCommandSink;
  private definition: ActionMapDefinition | null = null;

  constructor(sink: ActionMapCommandSink, initialDefinition?: ActionMapDefinition) {
    this.sink = sink;
    this.definition = initialDefinition ? validateActionMapReplacement(initialDefinition) : null;
  }

  private send(cmd: ActionMapCommand): void {
    this.sink.sendCommand(cmd);
  }

  replaceDefinition(definition: ActionMapDefinition): void {
    const parsed = validateActionMapReplacement(definition);
    this.definition = parsed;
    this.send({ type: ACTION_MAP_COMMAND_TYPE, op: "replace", definition: parsed });
  }

  setActionBindings(action: string, bindings: unknown[]): void {
    // When this renderer-side helper knows the current definition, reject bad
    // rebinds synchronously instead of hiding the worker RPC rejection inside
    // SimWorkerHost's fire-and-forget sendCommand wrapper.
    if (this.definition) this.definition = actionMapDefinitionWithBindings(this.definition, action, bindings);
    this.send({ type: ACTION_MAP_COMMAND_TYPE, op: "setActionBindings", action, bindings: structuredClone(bindings) });
  }

  setContexts(player: number, contexts: string[]): void {
    this.send({ type: ACTION_MAP_COMMAND_TYPE, op: "setContexts", player, contexts: [...contexts] });
  }

  pushContext(player: number, context: string): void {
    this.send({ type: ACTION_MAP_COMMAND_TYPE, op: "pushContext", player, context });
  }

  popContext(player: number, context?: string): void {
    this.send({ type: ACTION_MAP_COMMAND_TYPE, op: "popContext", player, context });
  }

  reset(): void {
    this.send({ type: ACTION_MAP_COMMAND_TYPE, op: "reset" });
  }
}

/** Return a validated copy of `definition` with one action's bindings
 *  replaced. Structural errors and hard binding conflicts throw. */
export function actionMapDefinitionWithBindings(
  definition: ActionMapDefinition,
  actionName: string,
  bindings: unknown[],
): ActionMapDefinition {
  const def = parseActionMapDefinition(definition);
  const action = def.actions.find((a) => a.name === actionName);
  if (!action) throw new Error(`Unknown input action "${actionName}"`);
  (action as { bindings: unknown[] }).bindings = structuredClone(bindings);
  const errors = validateActionMapDefinition(def);
  if (errors.length) throw new Error(`Invalid action bindings for "${actionName}:\n${errors.join("\n")}`);
  const conflict = detectBindingConflicts(def).find((c) => c.severity === "error");
  if (conflict) throw new Error(`Conflicting action bindings for "${actionName}": ${conflict.message}`);
  return def;
}

/** Validate a replacement definition and reject hard binding conflicts. */
export function validateActionMapReplacement(definition: ActionMapDefinition): ActionMapDefinition {
  const def = parseActionMapDefinition(definition);
  const conflict = detectBindingConflicts(def).find((c) => c.severity === "error");
  if (conflict) throw new Error(`Conflicting action-map definition: ${conflict.message}`);
  return def;
}

// ── Runtime ───────────────────────────────────────────────────────────────

export class ActionMapRuntime {
  private definition: ActionMapDefinition;
  private players = new Map<number, PlayerRuntimeState>();
  private queuedCommands: ActionMapCommand[] = [];

  constructor(definition?: ActionMapDefinition) {
    this.definition = definition
      ? parseActionMapDefinition(definition)
      : { version: ACTION_MAP_VERSION, actions: [] };
  }

  getDefinition(): ActionMapDefinition {
    return structuredClone(this.definition);
  }

  replaceDefinition(definition: ActionMapDefinition): void {
    this.definition = parseActionMapDefinition(definition);
    for (const player of this.players.values()) this.resetPlayerActionState(player);
  }

  reset(): void {
    this.players.clear();
    this.queuedCommands.length = 0;
  }

  /** Queue one replicated command. Returns true when the command belongs to
   *  the action-map protocol, false otherwise so apps can chain their own
   *  createSimWorker onCommand handler. */
  handleCommand(cmd: unknown): boolean {
    if (!isActionMapCommand(cmd)) return false;
    // Validate mutating definition commands at the RPC boundary rather than
    // throwing later inside a simulation tick.
    if (cmd.op === "replace") validateActionMapReplacement(cmd.definition);
    if (cmd.op === "setActionBindings") this.validatedDefinitionWithBindings(cmd.action, cmd.bindings);
    this.queuedCommands.push(structuredClone(cmd));
    return true;
  }

  setContexts(player: number, contexts: string[]): void {
    const p = this.ensurePlayer(player);
    p.contexts = [...new Set(contexts)];
    this.resetPlayerActionState(p);
  }

  getContexts(player: number): string[] {
    return [...this.ensurePlayer(player).contexts];
  }

  pushContext(player: number, context: string): void {
    const p = this.ensurePlayer(player);
    if (!p.contexts.includes(context)) p.contexts.push(context);
    this.resetPlayerActionState(p);
  }

  popContext(player: number, context?: string): void {
    const p = this.ensurePlayer(player);
    if (context === undefined) p.contexts.pop();
    else p.contexts = p.contexts.filter((c) => c !== context);
    this.resetPlayerActionState(p);
  }

  /** Evaluate one fixed-tick input frame for one player. Call exactly once
   *  per player per sim tick, before gameplay reads action state. */
  update(playerIdx: number, frame: ActionInputFrame, dt: number): void {
    this.drainCommands();
    const player = this.ensurePlayer(playerIdx);
    const previous = player.previousFrame ?? emptyActionInputFrame();
    player.time += dt;

    const outputs = freshOutputs(this.definition);
    this.definition.actions.forEach((action) => {
      if (!actionActiveInContexts(action, player.contexts)) return;
      if (action.kind === "digital") this.evaluateDigitalAction(player, action, frame, previous, dt, outputs);
      else if (action.kind === "axis") outputs.axis[action.name] = this.evaluateAxisAction(action, frame);
      else outputs.axis2[action.name] = this.evaluateAxis2Action(action, frame);
    });

    player.outputs = outputs;
    player.previousFrame = cloneActionInputFrame(frame);
  }

  snapshot(playerIdx: number): ActionSnapshot {
    const out = this.ensurePlayer(playerIdx).outputs;
    return {
      digital: Object.fromEntries(Object.entries(out.digital).map(([k, v]) => [k, { ...v }])),
      axis: { ...out.axis },
      axis2: Object.fromEntries(Object.entries(out.axis2).map(([k, v]) => [k, { ...v }])),
    };
  }

  isActive(player: number, action: string): boolean {
    return this.ensurePlayer(player).outputs.digital[action]?.active ?? false;
  }

  wasTriggered(player: number, action: string): boolean {
    return this.ensurePlayer(player).outputs.digital[action]?.triggered ?? false;
  }

  wasReleased(player: number, action: string): boolean {
    return this.ensurePlayer(player).outputs.digital[action]?.released ?? false;
  }

  axis(player: number, action: string): number {
    return this.ensurePlayer(player).outputs.axis[action] ?? 0;
  }

  axis2(player: number, action: string): { x: number; y: number } {
    return { ...(this.ensurePlayer(player).outputs.axis2[action] ?? { x: 0, y: 0 }) };
  }

  /** Capture evaluator state for fixed-timestep rollback/session snapshots.
   *  Input itself remains transport-owned; this captures temporal gesture
   *  progress, contexts, previous-frame edge baselines, and the latest output. */
  captureState(): ActionMapRuntimeCapture {
    const players: ActionMapRuntimeCapture["players"] = {};
    for (const [idx, player] of this.players.entries()) {
      players[String(idx)] = {
        contexts: [...player.contexts],
        time: player.time,
        previousFrame: player.previousFrame ? {
          keys: [...player.previousFrame.keys],
          mouseButtons: [...player.previousFrame.mouseButtons],
          controllerButtons: [...player.previousFrame.controllerButtons],
          controllerAxes: [...player.previousFrame.controllerAxes],
          mouseX: player.previousFrame.mouseX,
          mouseY: player.previousFrame.mouseY,
          mouseDx: player.previousFrame.mouseDx,
          mouseDy: player.previousFrame.mouseDy,
          wheel: player.previousFrame.wheel,
        } : null,
        digitalBindings: Object.fromEntries(
          [...player.digitalBindings.entries()].map(([name, states]) => [name, states.map((state) => ({ ...state }))]),
        ),
        outputs: this.snapshot(idx),
      };
    }
    return {
      version: 1,
      definition: this.getDefinition(),
      players,
    };
  }

  /** Restore a capture produced by captureState(). The definition embedded in
   *  the capture is authoritative; queued replication commands are dropped
   *  because they belong to the pre-restore timeline. */
  restoreState(capture: ActionMapRuntimeCapture): void {
    if (!capture || capture.version !== 1) throw new Error("Unsupported action-map runtime capture");
    this.definition = parseActionMapDefinition(capture.definition);
    this.players.clear();
    this.queuedCommands.length = 0;
    for (const [key, saved] of Object.entries(capture.players ?? {})) {
      const idx = Number(key);
      if (!Number.isInteger(idx) || idx < 0) continue;
      const previousFrame = saved.previousFrame ? {
        keys: new Set(saved.previousFrame.keys ?? []),
        mouseButtons: new Set(saved.previousFrame.mouseButtons ?? []),
        controllerButtons: new Set(saved.previousFrame.controllerButtons ?? []),
        controllerAxes: Array.from({ length: 8 }, (_, i) => saved.previousFrame?.controllerAxes?.[i] ?? 0),
        mouseX: saved.previousFrame.mouseX ?? 0,
        mouseY: saved.previousFrame.mouseY ?? 0,
        mouseDx: saved.previousFrame.mouseDx ?? 0,
        mouseDy: saved.previousFrame.mouseDy ?? 0,
        wheel: saved.previousFrame.wheel ?? 0,
      } : null;
      const player: PlayerRuntimeState = {
        contexts: [...(saved.contexts ?? [])],
        time: Number.isFinite(saved.time) ? saved.time : 0,
        previousFrame,
        digitalBindings: new Map(),
        outputs: freshOutputs(this.definition),
      };
      this.definition.actions.forEach((action) => {
        if (action.kind !== "digital") return;
        const stored = saved.digitalBindings?.[action.name];
        player.digitalBindings.set(action.name, action.bindings.map((_, i) => ({
          ...freshDigitalBindingState(),
          ...stored?.[i],
        })));
      });
      if (saved.outputs) {
        player.outputs = {
          digital: Object.fromEntries(Object.entries(saved.outputs.digital ?? {}).map(([k, v]) => [k, { ...v }])),
          axis: { ...saved.outputs.axis },
          axis2: Object.fromEntries(Object.entries(saved.outputs.axis2 ?? {}).map(([k, v]) => [k, { ...v }])),
        };
      }
      this.players.set(idx, player);
    }
  }

  private ensurePlayer(playerIdx: number): PlayerRuntimeState {
    let player = this.players.get(playerIdx);
    if (!player) {
      player = {
        contexts: [],
        time: 0,
        previousFrame: null,
        digitalBindings: new Map(),
        outputs: freshOutputs(this.definition),
      };
      this.players.set(playerIdx, player);
      this.resetPlayerActionState(player, false);
    }
    return player;
  }

  private resetPlayerActionState(player: PlayerRuntimeState, primeOnNext = true): void {
    player.digitalBindings.clear();
    this.definition.actions.forEach((action) => {
      if (action.kind === "digital") {
        player.digitalBindings.set(action.name, action.bindings.map(() => ({
          ...freshDigitalBindingState(),
          primeOnNext,
        })));
      }
    });
    player.outputs = freshOutputs(this.definition);
  }

  private drainCommands(): void {
    if (!this.queuedCommands.length) return;
    const commands = this.queuedCommands.splice(0, this.queuedCommands.length);
    commands.forEach((cmd) => {
      switch (cmd.op) {
        case "replace":
          this.replaceDefinition(cmd.definition);
          break;
        case "setActionBindings":
          this.definition = this.validatedDefinitionWithBindings(cmd.action, cmd.bindings);
          for (const player of this.players.values()) this.resetPlayerActionState(player);
          break;
        case "setContexts":
          this.setContexts(cmd.player, cmd.contexts);
          break;
        case "pushContext":
          this.pushContext(cmd.player, cmd.context);
          break;
        case "popContext":
          this.popContext(cmd.player, cmd.context);
          break;
        case "reset":
          this.reset();
          break;
      }
    });
  }

  private validatedDefinitionWithBindings(actionName: string, bindings: unknown[]): ActionMapDefinition {
    return actionMapDefinitionWithBindings(this.definition, actionName, bindings);
  }

  private evaluateDigitalAction(
    player: PlayerRuntimeState,
    action: DigitalActionDefinition,
    frame: ActionInputFrame,
    previous: ActionInputFrame,
    dt: number,
    outputs: ActionSnapshot,
  ): void {
    let states = player.digitalBindings.get(action.name);
    if (!states || states.length !== action.bindings.length) {
      states = action.bindings.map(() => freshDigitalBindingState());
      player.digitalBindings.set(action.name, states);
    }

    const wasCompositeActive = player.outputs.digital[action.name]?.active ?? false;
    let triggered = false;
    let active = false;
    for (let i = 0; i < action.bindings.length; i++) {
      const state = states[i];
      const result = evaluateDigitalBinding(action.bindings[i], state, frame, previous, dt, player.time);
      state.active = result.active;
      triggered ||= result.triggered;
      active ||= result.active;
    }
    outputs.digital[action.name] = { active, triggered, released: wasCompositeActive && !active };
  }

  private evaluateAxisAction(action: Extract<ActionDefinition, { kind: "axis" }>, frame: ActionInputFrame): number {
    let sum = 0;
    action.bindings.forEach((binding) => {
      sum += processAxisValue(axisSourceValue(binding.source, frame), binding);
    });
    return Math.max(-1, Math.min(1, sum));
  }

  private evaluateAxis2Action(action: Extract<ActionDefinition, { kind: "axis2" }>, frame: ActionInputFrame): { x: number; y: number } {
    let x = 0;
    let y = 0;
    action.bindings.forEach((binding) => {
      const v = axis2SourceValue(binding.source, frame);
      let bx = processAxisValue(v.x, binding);
      let by = processAxisValue(v.y, binding);
      if (binding.normalize !== false) {
        const len = Math.hypot(bx, by);
        if (len > 1) {
          bx /= len;
          by /= len;
        }
      }
      x += bx;
      y += by;
    });
    // axis2 values are directional unit vectors at most. Summed simultaneous
    // devices are magnitude-clamped after each binding's own normalization.
    const len = Math.hypot(x, y);
    if (len > 1) {
      x /= len;
      y /= len;
    }
    return { x, y };
  }
}
