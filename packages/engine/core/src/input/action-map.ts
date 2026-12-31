// ============================================================================
// action-map — serializable, device-independent input action definitions.
//
// The runtime evaluator lives in action-runtime.ts. This file is deliberately
// headless: definitions are plain JSON so renderer-side binding editors can
// persist them and replicate them into the fixed-timestep sim worker.
// ============================================================================

export const ACTION_MAP_VERSION = 1 as const;

export type DigitalControl =
  | { type: "key"; code: number }
  | { type: "mouseButton"; button: number }
  | { type: "controllerButton"; button: number }
  | { type: "controllerAxis"; axis: number; direction?: -1 | 1; threshold?: number }
  | { type: "mouseDelta"; axis: "x" | "y"; direction?: -1 | 1; threshold?: number }
  | { type: "wheel"; direction?: -1 | 1; threshold?: number };

export type AxisSource =
  | { type: "controllerAxis"; axis: number }
  | { type: "mouseDelta"; axis: "x" | "y" }
  | { type: "wheel" }
  | { type: "digitalPair"; negative: DigitalControl; positive: DigitalControl };

export type Axis2Source =
  | { type: "controllerStick"; xAxis: number; yAxis: number }
  | { type: "mouseDelta" }
  | { type: "digitalPad"; up: DigitalControl; down: DigitalControl; left: DigitalControl; right: DigitalControl };

export type DigitalTrigger =
  | { kind: "down" }
  | { kind: "pressed" }
  | { kind: "released" }
  | { kind: "tap"; maxDuration?: number }
  | { kind: "doubleTap"; maxDuration?: number; maxInterval?: number }
  | { kind: "hold"; duration: number };

export type DigitalBinding =
  | {
      type: "button";
      control: DigitalControl;
      /** Chord modifiers — every modifier must be down for the chord to engage. */
      modifiers?: DigitalControl[];
      trigger?: DigitalTrigger;
    }
  | {
      type: "sequence";
      steps: DigitalControl[];
      /** Maximum seconds between neighboring steps. Default 0.5. */
      maxInterval?: number;
      /** Maximum seconds for the whole sequence. Default unbounded. */
      timeout?: number;
    };

export interface AxisProcessing {
  /** Normalized dead zone in [0,1). Values inside it collapse to zero. */
  deadzone?: number;
  invert?: boolean;
  scale?: number;
  /** Clamp each binding contribution to [-1,1]. Default true. */
  clamp?: boolean;
}

export type AxisBinding = AxisProcessing & {
  type: "axis";
  source: AxisSource;
};

export interface Axis2Processing extends AxisProcessing {
  /** Clamp the summed vector to unit length. Default true. */
  normalize?: boolean;
}

export type Axis2Binding = Axis2Processing & {
  type: "axis2";
  source: Axis2Source;
};

interface ActionBase {
  name: string;
  /** Empty/omitted means active in every context. Otherwise the action is
   *  active when any named context is active for that player. */
  contexts?: string[];
  description?: string;
}

export interface DigitalActionDefinition extends ActionBase {
  kind: "digital";
  bindings: DigitalBinding[];
}

export interface AxisActionDefinition extends ActionBase {
  kind: "axis";
  bindings: AxisBinding[];
}

export interface Axis2ActionDefinition extends ActionBase {
  kind: "axis2";
  bindings: Axis2Binding[];
}

export type ActionDefinition = DigitalActionDefinition | AxisActionDefinition | Axis2ActionDefinition;

export interface ActionMapDefinition {
  version: typeof ACTION_MAP_VERSION;
  actions: ActionDefinition[];
}

export interface ActionMapJsonOptions {
  pretty?: boolean;
}

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null;
}

function num(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v);
}

function intIn(v: unknown, min: number, max: number): v is number {
  return typeof v === "number" && Number.isInteger(v) && v >= min && v <= max;
}

function validateDigitalControl(c: unknown, path: string, errors: string[]): void {
  if (!isObj(c) || typeof c.type !== "string") {
    errors.push(`${path}: control must be an object`);
    return;
  }
  switch (c.type) {
    case "key":
      if (!intIn(c.code, 0, 255)) errors.push(`${path}.code: expected integer 0..255`);
      break;
    case "mouseButton":
      if (!intIn(c.button, 0, 31)) errors.push(`${path}.button: expected integer 0..31`);
      break;
    case "controllerButton":
      if (!intIn(c.button, 0, 63)) errors.push(`${path}.button: expected integer 0..63`);
      break;
    case "controllerAxis":
      if (!intIn(c.axis, 0, 7)) errors.push(`${path}.axis: expected integer 0..7`);
      validateDirectionThreshold(c, path, errors);
      break;
    case "mouseDelta":
      if (c.axis !== "x" && c.axis !== "y") errors.push(`${path}.axis: expected "x" or "y"`);
      validateDirectionThreshold(c, path, errors);
      break;
    case "wheel":
      validateDirectionThreshold(c, path, errors);
      break;
    default:
      errors.push(`${path}.type: unknown digital control "${c.type}"`);
  }
}

function validateDirectionThreshold(c: Record<string, unknown>, path: string, errors: string[]): void {
  if (c.direction !== undefined && c.direction !== -1 && c.direction !== 1) {
    errors.push(`${path}.direction: expected -1 or 1`);
  }
  if (c.threshold !== undefined && (!num(c.threshold) || c.threshold <= 0)) {
    errors.push(`${path}.threshold: expected positive finite number`);
  }
}

function validateAxisSource(s: unknown, path: string, errors: string[]): void {
  if (!isObj(s) || typeof s.type !== "string") {
    errors.push(`${path}: axis source must be an object`);
    return;
  }
  switch (s.type) {
    case "controllerAxis":
      if (!intIn(s.axis, 0, 7)) errors.push(`${path}.axis: expected integer 0..7`);
      break;
    case "mouseDelta":
      if (s.axis !== "x" && s.axis !== "y") errors.push(`${path}.axis: expected "x" or "y"`);
      break;
    case "wheel":
      break;
    case "digitalPair":
      validateDigitalControl(s.negative, `${path}.negative`, errors);
      validateDigitalControl(s.positive, `${path}.positive`, errors);
      break;
    default:
      errors.push(`${path}.type: unknown axis source "${s.type}"`);
  }
}

function validateAxis2Source(s: unknown, path: string, errors: string[]): void {
  if (!isObj(s) || typeof s.type !== "string") {
    errors.push(`${path}: axis2 source must be an object`);
    return;
  }
  switch (s.type) {
    case "controllerStick":
      if (!intIn(s.xAxis, 0, 7)) errors.push(`${path}.xAxis: expected integer 0..7`);
      if (!intIn(s.yAxis, 0, 7)) errors.push(`${path}.yAxis: expected integer 0..7`);
      break;
    case "mouseDelta":
      break;
    case "digitalPad":
      validateDigitalControl(s.up, `${path}.up`, errors);
      validateDigitalControl(s.down, `${path}.down`, errors);
      validateDigitalControl(s.left, `${path}.left`, errors);
      validateDigitalControl(s.right, `${path}.right`, errors);
      break;
    default:
      errors.push(`${path}.type: unknown axis2 source "${s.type}"`);
  }
}

function validateProcessing(b: Record<string, unknown>, path: string, errors: string[]): void {
  if (b.deadzone !== undefined && (!num(b.deadzone) || b.deadzone < 0 || b.deadzone >= 1)) {
    errors.push(`${path}.deadzone: expected 0 <= deadzone < 1`);
  }
  if (b.scale !== undefined && !num(b.scale)) errors.push(`${path}.scale: expected finite number`);
  if (b.invert !== undefined && typeof b.invert !== "boolean") errors.push(`${path}.invert: expected boolean`);
  if (b.clamp !== undefined && typeof b.clamp !== "boolean") errors.push(`${path}.clamp: expected boolean`);
  if (b.normalize !== undefined && typeof b.normalize !== "boolean") errors.push(`${path}.normalize: expected boolean`);
}

function validateTrigger(t: unknown, path: string, errors: string[]): void {
  if (t === undefined) return;
  if (!isObj(t) || typeof t.kind !== "string") {
    errors.push(`${path}: trigger must be an object`);
    return;
  }
  switch (t.kind) {
    case "down":
    case "pressed":
    case "released":
      break;
    case "tap":
      if (t.maxDuration !== undefined && (!num(t.maxDuration) || t.maxDuration <= 0)) {
        errors.push(`${path}.maxDuration: expected positive finite seconds`);
      }
      break;
    case "doubleTap":
      if (t.maxDuration !== undefined && (!num(t.maxDuration) || t.maxDuration <= 0)) {
        errors.push(`${path}.maxDuration: expected positive finite seconds`);
      }
      if (t.maxInterval !== undefined && (!num(t.maxInterval) || t.maxInterval <= 0)) {
        errors.push(`${path}.maxInterval: expected positive finite seconds`);
      }
      break;
    case "hold":
      if (!num(t.duration) || t.duration <= 0) errors.push(`${path}.duration: expected positive finite seconds`);
      break;
    default:
      errors.push(`${path}.kind: unknown trigger "${t.kind}"`);
  }
}

function validateDigitalBinding(b: unknown, path: string, errors: string[]): void {
  if (!isObj(b)) {
    errors.push(`${path}: binding must be an object`);
    return;
  }
  if (b.type === "button") {
    validateDigitalControl(b.control, `${path}.control`, errors);
    if (b.modifiers !== undefined) {
      if (!Array.isArray(b.modifiers)) errors.push(`${path}.modifiers: expected array`);
      else b.modifiers.forEach((m, i) => validateDigitalControl(m, `${path}.modifiers[${i}]`, errors));
    }
    validateTrigger(b.trigger, `${path}.trigger`, errors);
    return;
  }
  if (b.type === "sequence") {
    if (!Array.isArray(b.steps) || b.steps.length < 2) {
      errors.push(`${path}.steps: expected at least two controls`);
    } else {
      b.steps.forEach((step, i) => validateDigitalControl(step, `${path}.steps[${i}]`, errors));
    }
    if (b.maxInterval !== undefined && (!num(b.maxInterval) || b.maxInterval <= 0)) {
      errors.push(`${path}.maxInterval: expected positive finite seconds`);
    }
    if (b.timeout !== undefined && (!num(b.timeout) || b.timeout <= 0)) {
      errors.push(`${path}.timeout: expected positive finite seconds`);
    }
    return;
  }
  errors.push(`${path}.type: expected "button" or "sequence"`);
}

/** Validate a definition, returning human-readable errors rather than throwing. */
export function validateActionMapDefinition(def: unknown): string[] {
  const errors: string[] = [];
  if (!isObj(def)) return ["definition: expected object"];
  if (def.version !== ACTION_MAP_VERSION) errors.push(`definition.version: expected ${ACTION_MAP_VERSION}`);
  if (!Array.isArray(def.actions)) {
    errors.push("definition.actions: expected array");
    return errors;
  }
  const names = new Set<string>();
  def.actions.forEach((action, ai) => {
    const path = `actions[${ai}]`;
    if (!isObj(action)) {
      errors.push(`${path}: expected object`);
      return;
    }
    if (typeof action.name !== "string" || action.name.length === 0) {
      errors.push(`${path}.name: expected non-empty string`);
    } else if (names.has(action.name)) {
      errors.push(`${path}.name: duplicate action "${action.name}"`);
    } else {
      names.add(action.name);
    }
    if (action.contexts !== undefined && (!Array.isArray(action.contexts) || action.contexts.some((c) => typeof c !== "string" || c.length === 0))) {
      errors.push(`${path}.contexts: expected array of non-empty strings`);
    }
    if (!Array.isArray(action.bindings)) {
      errors.push(`${path}.bindings: expected array`);
      return;
    }
    if (action.kind === "digital") {
      action.bindings.forEach((b, bi) => validateDigitalBinding(b, `${path}.bindings[${bi}]`, errors));
    } else if (action.kind === "axis") {
      action.bindings.forEach((b, bi) => {
        if (!isObj(b) || b.type !== "axis") {
          errors.push(`${path}.bindings[${bi}].type: expected "axis"`);
          return;
        }
        validateAxisSource(b.source, `${path}.bindings[${bi}].source`, errors);
        validateProcessing(b, `${path}.bindings[${bi}]`, errors);
      });
    } else if (action.kind === "axis2") {
      action.bindings.forEach((b, bi) => {
        if (!isObj(b) || b.type !== "axis2") {
          errors.push(`${path}.bindings[${bi}].type: expected "axis2"`);
          return;
        }
        validateAxis2Source(b.source, `${path}.bindings[${bi}].source`, errors);
        validateProcessing(b, `${path}.bindings[${bi}]`, errors);
      });
    } else {
      errors.push(`${path}.kind: expected "digital", "axis", or "axis2"`);
    }
  });
  return errors;
}

/** Validate and structurally clone a definition. Throws with all validation errors. */
export function parseActionMapDefinition(input: unknown): ActionMapDefinition {
  const value = typeof input === "string" ? JSON.parse(input) : input;
  const errors = validateActionMapDefinition(value);
  if (errors.length) throw new Error(`Invalid action map:\n${errors.join("\n")}`);
  return structuredClone(value) as ActionMapDefinition;
}

export function serializeActionMapDefinition(def: ActionMapDefinition, opts?: ActionMapJsonOptions): string {
  const errors = validateActionMapDefinition(def);
  if (errors.length) throw new Error(`Invalid action map:\n${errors.join("\n")}`);
  return JSON.stringify(def, null, opts?.pretty ? 2 : undefined);
}

export function defineActionMap(def: Omit<ActionMapDefinition, "version">): ActionMapDefinition {
  return parseActionMapDefinition({ version: ACTION_MAP_VERSION, ...def });
}

export function digitalControlEquals(a: DigitalControl, b: DigitalControl): boolean {
  if (a.type !== b.type) return false;
  switch (a.type) {
    case "key": return a.code === (b as typeof a).code;
    case "mouseButton": return a.button === (b as typeof a).button;
    case "controllerButton": return a.button === (b as typeof a).button;
    case "controllerAxis": {
      const other = b as typeof a;
      return a.axis === other.axis && (a.direction ?? 1) === (other.direction ?? 1) && (a.threshold ?? 0.5) === (other.threshold ?? 0.5);
    }
    case "mouseDelta": {
      const other = b as typeof a;
      return a.axis === other.axis && (a.direction ?? 1) === (other.direction ?? 1) && (a.threshold ?? 0.5) === (other.threshold ?? 0.5);
    }
    case "wheel": {
      const other = b as typeof a;
      return (a.direction ?? 1) === (other.direction ?? 1) && (a.threshold ?? 0.5) === (other.threshold ?? 0.5);
    }
  }
}

// ── Conflict analysis ─────────────────────────────────────────────────────

export interface BindingConflict {
  severity: "error" | "warning";
  type: "duplicate" | "subset";
  actions: [string, string];
  bindingKeys: [string, string];
  message: string;
}

function contextsOverlap(a?: string[], b?: string[]): boolean {
  if (!a?.length || !b?.length) return true;
  const set = new Set(a);
  return b.some((c) => set.has(c));
}

function digitalControlKey(c: DigitalControl): string {
  switch (c.type) {
    case "key": return `key:${c.code}`;
    case "mouseButton": return `mouse:${c.button}`;
    case "controllerButton": return `padbtn:${c.button}`;
    case "controllerAxis": return `padaxis:${c.axis}:${c.direction ?? 1}:${c.threshold ?? 0.5}`;
    case "mouseDelta": return `mouse-delta:${c.axis}:${c.direction ?? 1}:${c.threshold ?? 0.5}`;
    case "wheel": return `wheel:${c.direction ?? 1}:${c.threshold ?? 0.5}`;
  }
}

function buttonChordKey(b: Extract<DigitalBinding, { type: "button" }>): string {
  const keys = [digitalControlKey(b.control), ...(b.modifiers ?? []).map(digitalControlKey)].sort();
  return keys.join("+");
}

function digitalBindingKey(b: DigitalBinding): string {
  if (b.type === "sequence") return `seq:${b.steps.map(digitalControlKey).join(">")}`;
  return `chord:${buttonChordKey(b)}`;
}

/** Conservative static conflict analysis for binding editors. Exact duplicate
 *  digital chords/sequences in overlapping contexts are errors; one chord
 *  that is a strict subset of another is a shadowing warning. Axis reuse is
 *  common and therefore not reported unless the entire serialized source is
 *  identical. */
export function detectBindingConflicts(def: ActionMapDefinition): BindingConflict[] {
  const out: BindingConflict[] = [];
  const actions = def.actions;
  for (let i = 0; i < actions.length; i++) {
    for (let j = i + 1; j < actions.length; j++) {
      const a = actions[i];
      const b = actions[j];
      if (!contextsOverlap(a.contexts, b.contexts)) continue;
      if (a.kind === "digital" && b.kind === "digital") {
        a.bindings.forEach((ba) => {
          b.bindings.forEach((bb) => {
            const ka = digitalBindingKey(ba);
            const kb = digitalBindingKey(bb);
            if (ka === kb) {
              out.push({
                severity: "error", type: "duplicate", actions: [a.name, b.name], bindingKeys: [ka, kb],
                message: `"${a.name}" and "${b.name}" use the same input in overlapping contexts`,
              });
              return;
            }
            if (ba.type === "button" && bb.type === "button") {
              const sa = new Set(buttonChordKey(ba).split("+"));
              const sb = new Set(buttonChordKey(bb).split("+"));
              const aSubset = [...sa].every((x) => sb.has(x));
              const bSubset = [...sb].every((x) => sa.has(x));
              if (aSubset !== bSubset) {
                out.push({
                  severity: "warning", type: "subset", actions: [a.name, b.name], bindingKeys: [ka, kb],
                  message: `"${aSubset ? a.name : b.name}" may be shadowed by the larger chord on "${aSubset ? b.name : a.name}"`,
                });
              }
            }
          });
        });
      } else if ((a.kind === "axis" && b.kind === "axis") || (a.kind === "axis2" && b.kind === "axis2")) {
        a.bindings.forEach((ba) => {
          b.bindings.forEach((bb) => {
            const ka = JSON.stringify(ba.source);
            const kb = JSON.stringify(bb.source);
            if (ka === kb) {
              out.push({
                severity: "warning", type: "duplicate", actions: [a.name, b.name], bindingKeys: [ka, kb],
                message: `"${a.name}" and "${b.name}" read the same axis source in overlapping contexts`,
              });
            }
          });
        });
      }
    }
  }
  return out;
}

// ── UI-facing labels / glyph metadata primitives ──────────────────────────

const KEY_NAMES: Record<number, string> = {
  8: "Backspace", 9: "Tab", 13: "Enter", 16: "Shift", 17: "Ctrl", 18: "Alt",
  19: "Pause", 20: "Caps Lock", 27: "Esc", 32: "Space", 33: "Page Up", 34: "Page Down",
  35: "End", 36: "Home", 37: "Left", 38: "Up", 39: "Right", 40: "Down",
  45: "Insert", 46: "Delete", 91: "Meta", 93: "Menu",
  112: "F1", 113: "F2", 114: "F3", 115: "F4", 116: "F5", 117: "F6",
  118: "F7", 119: "F8", 120: "F9", 121: "F10", 122: "F11", 123: "F12",
  144: "Num Lock", 145: "Scroll Lock", 186: ";", 187: "=", 188: ",", 189: "-",
  190: ".", 191: "/", 192: "`", 219: "[", 220: "\\", 221: "]", 222: "'",
};

export function keyLabel(code: number): string {
  if (code >= 65 && code <= 90) return String.fromCharCode(code);
  if (code >= 48 && code <= 57) return String.fromCharCode(code);
  return KEY_NAMES[code] ?? `Key ${code}`;
}

export interface ControlDescriptor {
  device: "keyboard" | "mouse" | "controller";
  label: string;
  /** Machine-stable token suitable for choosing an icon in a UI toolkit. */
  token: string;
  /** Standard controller button bit when the control is one. Consumers can
   *  pass this plus the connected PadType to libraries/controller glyphFor(). */
  controllerButton?: number;
  controllerAxis?: number;
}

export function describeDigitalControl(control: DigitalControl): ControlDescriptor {
  switch (control.type) {
    case "key":
      return { device: "keyboard", label: keyLabel(control.code), token: `key:${control.code}` };
    case "mouseButton":
      return { device: "mouse", label: `Mouse ${control.button + 1}`, token: `mouse:${control.button}` };
    case "controllerButton":
      return { device: "controller", label: `Pad Button ${control.button}`, token: `padbtn:${control.button}`, controllerButton: control.button };
    case "controllerAxis": {
      const dir = (control.direction ?? 1) > 0 ? "+" : "-";
      return { device: "controller", label: `Pad Axis ${control.axis}${dir}`, token: `padaxis:${control.axis}:${dir}`, controllerAxis: control.axis };
    }
    case "mouseDelta": {
      const dir = (control.direction ?? 1) > 0 ? "+" : "-";
      return { device: "mouse", label: `Mouse ${control.axis.toUpperCase()}${dir}`, token: `mouse-delta:${control.axis}:${dir}` };
    }
    case "wheel": {
      const dir = (control.direction ?? 1) > 0 ? "Up" : "Down";
      return { device: "mouse", label: `Wheel ${dir}`, token: `wheel:${dir.toLowerCase()}` };
    }
  }
}
