import { KEY } from "../sab/app-input";
import type { ActionInputFrame } from "./action-input";
import { emptyActionInputFrame } from "./action-input";
import {
    defineActionMap,
    detectBindingConflicts,
    parseActionMapDefinition,
    serializeActionMapDefinition,
    validateActionMapDefinition,
} from "./action-map";
import { ACTION_MAP_COMMAND_TYPE, ActionMapReplication, ActionMapRuntime, type ActionMapCommand } from "./action-runtime";

function frame(overrides?: {
  keys?: number[];
  mouseButtons?: number[];
  controllerButtons?: number[];
  controllerAxes?: number[];
  mouseDx?: number;
  mouseDy?: number;
  wheel?: number;
}): ActionInputFrame {
  const base = emptyActionInputFrame();
  return {
    ...base,
    keys: new Set(overrides?.keys ?? []),
    mouseButtons: new Set(overrides?.mouseButtons ?? []),
    controllerButtons: new Set(overrides?.controllerButtons ?? []),
    controllerAxes: overrides?.controllerAxes ?? base.controllerAxes,
    mouseDx: overrides?.mouseDx ?? 0,
    mouseDy: overrides?.mouseDy ?? 0,
    wheel: overrides?.wheel ?? 0,
  };
}

const DT = 1 / 60;

describe("action map definitions", () => {
  it("validates, serializes, and parses a portable JSON definition", () => {
    const def = defineActionMap({
      actions: [
        {
          name: "jump",
          kind: "digital",
          bindings: [{ type: "button", control: { type: "key", code: KEY.SPACE } }],
        },
        {
          name: "moveX",
          kind: "axis",
          bindings: [{
            type: "axis",
            source: { type: "digitalPair", negative: { type: "key", code: KEY.A }, positive: { type: "key", code: KEY.D } },
          }],
        },
      ],
    });
    expect(validateActionMapDefinition(def)).toEqual([]);
    expect(parseActionMapDefinition(serializeActionMapDefinition(def))).toEqual(def);
  });

  it("rejects malformed definitions with actionable errors", () => {
    const errors = validateActionMapDefinition({
      version: 1,
      actions: [{ name: "bad", kind: "digital", bindings: [{ type: "button", control: { type: "key", code: 999 } }] }],
    });
    expect(errors.join("\n")).toContain("code");
    expect(() => parseActionMapDefinition({ version: 2, actions: [] })).toThrow(/version/);
  });

  it("detects duplicate chords and subset shadowing in overlapping contexts", () => {
    const def = defineActionMap({
      actions: [
        { name: "use", kind: "digital", contexts: ["game"], bindings: [{ type: "button", control: { type: "key", code: KEY.E } }] },
        { name: "useAgain", kind: "digital", contexts: ["game"], bindings: [{ type: "button", control: { type: "key", code: KEY.E } }] },
        {
          name: "chorded",
          kind: "digital",
          contexts: ["game"],
          bindings: [{ type: "button", control: { type: "key", code: KEY.E }, modifiers: [{ type: "key", code: KEY.SHIFT }] }],
        },
      ],
    });
    const conflicts = detectBindingConflicts(def);
    expect(conflicts.some((c) => c.type === "duplicate" && c.severity === "error")).toBe(true);
    expect(conflicts.some((c) => c.type === "subset" && c.severity === "warning")).toBe(true);
  });
});

describe("ActionMapRuntime digital evaluation", () => {
  it("evaluates down/pressed/release edges at the fixed-tick boundary", () => {
    const rt = new ActionMapRuntime(defineActionMap({
      actions: [{ name: "jump", kind: "digital", bindings: [{ type: "button", control: { type: "key", code: KEY.SPACE } }] }],
    }));

    rt.update(0, frame({ keys: [KEY.SPACE] }), DT);
    expect(rt.isActive(0, "jump")).toBe(true);
    expect(rt.wasTriggered(0, "jump")).toBe(true);

    rt.update(0, frame({ keys: [KEY.SPACE] }), DT);
    expect(rt.isActive(0, "jump")).toBe(true);
    expect(rt.wasTriggered(0, "jump")).toBe(false);

    rt.update(0, frame(), DT);
    expect(rt.isActive(0, "jump")).toBe(false);
    expect(rt.wasReleased(0, "jump")).toBe(true);
  });

  it("keeps pressed momentary while down remains continuous", () => {
    const rt = new ActionMapRuntime(defineActionMap({
      actions: [
        { name: "down", kind: "digital", bindings: [{ type: "button", control: { type: "key", code: KEY.E }, trigger: { kind: "down" } }] },
        { name: "pressed", kind: "digital", bindings: [{ type: "button", control: { type: "key", code: KEY.E }, trigger: { kind: "pressed" } }] },
      ],
    }));
    rt.update(0, frame({ keys: [KEY.E] }), DT);
    expect(rt.isActive(0, "down")).toBe(true);
    expect(rt.isActive(0, "pressed")).toBe(true);
    rt.update(0, frame({ keys: [KEY.E] }), DT);
    expect(rt.isActive(0, "down")).toBe(true);
    expect(rt.isActive(0, "pressed")).toBe(false);
  });

  it("does not report composite release while another binding remains active", () => {
    const rt = new ActionMapRuntime(defineActionMap({
      actions: [{
        name: "jump",
        kind: "digital",
        bindings: [
          { type: "button", control: { type: "key", code: KEY.SPACE } },
          { type: "button", control: { type: "key", code: KEY.E } },
        ],
      }],
    }));
    rt.update(0, frame({ keys: [KEY.SPACE, KEY.E] }), DT);
    rt.update(0, frame({ keys: [KEY.E] }), DT);
    expect(rt.isActive(0, "jump")).toBe(true);
    expect(rt.wasReleased(0, "jump")).toBe(false);
    rt.update(0, frame(), DT);
    expect(rt.wasReleased(0, "jump")).toBe(true);
  });

  it("supports chords without firing on the modifier alone", () => {
    const rt = new ActionMapRuntime(defineActionMap({
      actions: [{
        name: "quickSave",
        kind: "digital",
        bindings: [{
          type: "button",
          control: { type: "key", code: KEY.S },
          modifiers: [{ type: "key", code: KEY.CTRL }],
          trigger: { kind: "pressed" },
        }],
      }],
    }));
    rt.update(0, frame({ keys: [KEY.CTRL] }), DT);
    expect(rt.wasTriggered(0, "quickSave")).toBe(false);
    rt.update(0, frame({ keys: [KEY.CTRL, KEY.S] }), DT);
    expect(rt.wasTriggered(0, "quickSave")).toBe(true);
  });

  it("recognizes tap, double-tap, and hold gestures by fixed-step time", () => {
    const rt = new ActionMapRuntime(defineActionMap({
      actions: [
        { name: "tap", kind: "digital", bindings: [{ type: "button", control: { type: "key", code: KEY.E }, trigger: { kind: "tap", maxDuration: 0.2 } }] },
        { name: "double", kind: "digital", bindings: [{ type: "button", control: { type: "key", code: KEY.F }, trigger: { kind: "doubleTap", maxDuration: 0.2, maxInterval: 0.3 } }] },
        { name: "hold", kind: "digital", bindings: [{ type: "button", control: { type: "key", code: KEY.R }, trigger: { kind: "hold", duration: 0.1 } }] },
      ],
    }));

    rt.update(0, frame({ keys: [KEY.E, KEY.F, KEY.R] }), DT);
    rt.update(0, frame({ keys: [KEY.R] }), DT);
    expect(rt.wasTriggered(0, "tap")).toBe(true);
    expect(rt.wasTriggered(0, "double")).toBe(false);

    rt.update(0, frame({ keys: [KEY.F, KEY.R] }), DT);
    expect(rt.wasTriggered(0, "double")).toBe(true);

    // R has been down for three ticks (~50ms), not yet the 100ms hold.
    expect(rt.wasTriggered(0, "hold")).toBe(false);
    rt.update(0, frame({ keys: [KEY.R] }), DT);
    rt.update(0, frame({ keys: [KEY.R] }), DT);
    rt.update(0, frame({ keys: [KEY.R] }), DT);
    rt.update(0, frame({ keys: [KEY.R] }), DT);
    rt.update(0, frame({ keys: [KEY.R] }), DT);
    expect(rt.wasTriggered(0, "hold")).toBe(true);
    expect(rt.isActive(0, "hold")).toBe(true);
  });

  it("recognizes ordered sequences and resets on timeout", () => {
    const rt = new ActionMapRuntime(defineActionMap({
      actions: [{
        name: "cheat",
        kind: "digital",
        bindings: [{ type: "sequence", steps: [{ type: "key", code: KEY.UP }, { type: "key", code: KEY.DOWN }], maxInterval: 0.05 }],
      }],
    }));
    rt.update(0, frame({ keys: [KEY.UP] }), DT);
    rt.update(0, frame(), DT);
    rt.update(0, frame({ keys: [KEY.DOWN] }), DT);
    expect(rt.wasTriggered(0, "cheat")).toBe(true);

    rt.update(0, frame(), DT);
    rt.update(0, frame({ keys: [KEY.UP] }), DT);
    for (let i = 0; i < 5; i++) rt.update(0, frame(), DT);
    rt.update(0, frame({ keys: [KEY.DOWN] }), DT);
    expect(rt.wasTriggered(0, "cheat")).toBe(false);
  });

  it("restarts a sequence when a wrong press is the first step", () => {
    const rt = new ActionMapRuntime(defineActionMap({
      actions: [{
        name: "cheat",
        kind: "digital",
        bindings: [{ type: "sequence", steps: [{ type: "key", code: KEY.UP }, { type: "key", code: KEY.DOWN }] }],
      }],
    }));
    rt.update(0, frame({ keys: [KEY.UP] }), DT);
    rt.update(0, frame(), DT);
    // This UP is wrong while DOWN is expected, but it should immediately
    // become the first step of a fresh attempt.
    rt.update(0, frame({ keys: [KEY.UP] }), DT);
    rt.update(0, frame(), DT);
    rt.update(0, frame({ keys: [KEY.DOWN] }), DT);
    expect(rt.wasTriggered(0, "cheat")).toBe(true);
  });

  it("scopes actions by player contexts and resets gesture state on transition", () => {
    const rt = new ActionMapRuntime(defineActionMap({
      actions: [
        { name: "fire", kind: "digital", contexts: ["gameplay"], bindings: [{ type: "button", control: { type: "mouseButton", button: 0 } }] },
        { name: "confirm", kind: "digital", contexts: ["menu"], bindings: [{ type: "button", control: { type: "mouseButton", button: 0 } }] },
      ],
    }));
    rt.setContexts(0, ["menu"]);
    rt.update(0, frame({ mouseButtons: [0] }), DT);
    expect(rt.isActive(0, "fire")).toBe(false);
    // Entering menu while the button is already down must not manufacture a
    // confirm press edge.
    expect(rt.isActive(0, "confirm")).toBe(true);
    expect(rt.wasTriggered(0, "confirm")).toBe(false);

    rt.update(0, frame(), DT);
    rt.update(0, frame({ mouseButtons: [0] }), DT);
    expect(rt.wasTriggered(0, "confirm")).toBe(true);
    expect(rt.isActive(0, "fire")).toBe(false);
  });
});

describe("ActionMapRuntime axes and players", () => {
  it("evaluates digital-pair and analog axes with deadzone, inversion, and scale", () => {
    const rt = new ActionMapRuntime(defineActionMap({
      actions: [
        {
          name: "moveX",
          kind: "axis",
          bindings: [{
            type: "axis",
            source: { type: "digitalPair", negative: { type: "key", code: KEY.A }, positive: { type: "key", code: KEY.D } },
          }],
        },
        {
          name: "lookX",
          kind: "axis",
          bindings: [{ type: "axis", source: { type: "controllerAxis", axis: 2 }, deadzone: 0.2, invert: true, scale: 2 }],
        },
      ],
    }));
    rt.update(0, frame({ keys: [KEY.D] }), DT);
    expect(rt.axis(0, "moveX")).toBe(1);

    const axes = [0, 0, 0.1, 0, 0, 0, 0, 0];
    rt.update(0, frame({ controllerAxes: axes }), DT);
    expect(rt.axis(0, "lookX")).toBe(0);

    axes[2] = 0.6;
    rt.update(0, frame({ controllerAxes: axes }), DT);
    expect(rt.axis(0, "lookX")).toBeCloseTo(-1);
  });

  it("evaluates 2D stick/digital-pad actions and normalizes diagonals", () => {
    const rt = new ActionMapRuntime(defineActionMap({
      actions: [{
        name: "move",
        kind: "axis2",
        bindings: [{
          type: "axis2",
          source: {
            type: "digitalPad",
            up: { type: "key", code: KEY.W },
            down: { type: "key", code: KEY.S },
            left: { type: "key", code: KEY.A },
            right: { type: "key", code: KEY.D },
          },
        }],
      }],
    }));
    rt.update(0, frame({ keys: [KEY.W, KEY.D] }), DT);
    const v = rt.axis2(0, "move");
    expect(Math.hypot(v.x, v.y)).toBeCloseTo(1);
    expect(v.x).toBeGreaterThan(0);
    expect(v.y).toBeLessThan(0);
  });

  it("keeps action state independent per player", () => {
    const rt = new ActionMapRuntime(defineActionMap({
      actions: [{ name: "jump", kind: "digital", bindings: [{ type: "button", control: { type: "controllerButton", button: 0 } }] }],
    }));
    rt.update(0, frame({ controllerButtons: [0] }), DT);
    rt.update(1, frame(), DT);
    expect(rt.isActive(0, "jump")).toBe(true);
    expect(rt.isActive(1, "jump")).toBe(false);
  });
});

describe("action-map replication", () => {
  it("queues definition/context commands and applies them at the next tick boundary", () => {
    const sent: unknown[] = [];
    const replication = new ActionMapReplication({ sendCommand: (cmd) => sent.push(cmd) });
    const def = defineActionMap({
      actions: [{ name: "jump", kind: "digital", contexts: ["gameplay"], bindings: [{ type: "button", control: { type: "key", code: KEY.SPACE } }] }],
    });
    replication.replaceDefinition(def);
    replication.setContexts(0, ["gameplay"]);
    expect(sent.length).toBe(2);

    const rt = new ActionMapRuntime();
    sent.forEach((cmd) => expect(rt.handleCommand(cmd)).toBe(true));
    rt.update(0, frame({ keys: [KEY.SPACE] }), DT);
    expect(rt.isActive(0, "jump")).toBe(true);
  });

  it("validates rebinding commands renderer-side when the definition is known", () => {
    const sent: ActionMapCommand[] = [];
    const replication = new ActionMapReplication({ sendCommand: (cmd) => sent.push(cmd as ActionMapCommand) });
    replication.replaceDefinition(defineActionMap({
      actions: [
        { name: "use", kind: "digital", bindings: [{ type: "button", control: { type: "key", code: KEY.E } }] },
        { name: "jump", kind: "digital", bindings: [{ type: "button", control: { type: "key", code: KEY.F } }] },
      ],
    }));
    expect(() => replication.setActionBindings("use", [{ type: "button", control: { type: "key", code: KEY.F } }]))
      .toThrow(/Conflicting action bindings/);
    expect(sent.length).toBe(1);
  });

  it("rebinds an action through a validated replication command", () => {
    const initial = defineActionMap({
      actions: [{ name: "use", kind: "digital", bindings: [{ type: "button", control: { type: "key", code: KEY.E } }] }],
    });
    const rt = new ActionMapRuntime(initial);
    expect(rt.handleCommand({
      type: ACTION_MAP_COMMAND_TYPE,
      op: "setActionBindings",
      action: "use",
      bindings: [{ type: "button", control: { type: "key", code: KEY.F } }],
    })).toBe(true);
    rt.update(0, frame({ keys: [KEY.F] }), DT);
    expect(rt.isActive(0, "use")).toBe(true);

    expect(() => rt.handleCommand({
      type: ACTION_MAP_COMMAND_TYPE,
      op: "setActionBindings",
      action: "use",
      bindings: [{ type: "button", control: { type: "key", code: 999 } }],
    })).toThrow(/Invalid action bindings/);
  });

  it("rebinds axis actions through the same validated command path", () => {
    const rt = new ActionMapRuntime(defineActionMap({
      actions: [{
        name: "moveX",
        kind: "axis",
        bindings: [{ type: "axis", source: { type: "controllerAxis", axis: 0 } }],
      }],
    }));
    expect(rt.handleCommand({
      type: ACTION_MAP_COMMAND_TYPE,
      op: "setActionBindings",
      action: "moveX",
      bindings: [{
        type: "axis",
        source: {
          type: "digitalPair",
          negative: { type: "key", code: KEY.A },
          positive: { type: "key", code: KEY.D },
        },
      }],
    })).toBe(true);
    rt.update(0, frame({ keys: [KEY.D] }), DT);
    expect(rt.axis(0, "moveX")).toBe(1);
  });

  it("rejects a rebinding command that creates a hard conflict", () => {
    const rt = new ActionMapRuntime(defineActionMap({
      actions: [
        { name: "use", kind: "digital", bindings: [{ type: "button", control: { type: "key", code: KEY.E } }] },
        { name: "jump", kind: "digital", bindings: [{ type: "button", control: { type: "key", code: KEY.F } }] },
      ],
    }));
    expect(() => rt.handleCommand({
      type: ACTION_MAP_COMMAND_TYPE,
      op: "setActionBindings",
      action: "use",
      bindings: [{ type: "button", control: { type: "key", code: KEY.F } }],
    })).toThrow(/Conflicting action bindings/);
  });
});

describe("ActionMapRuntime capture/restore", () => {
  it("preserves temporal gesture progress and edge baselines for rollback", () => {
    const def = defineActionMap({
      actions: [
        { name: "hold", kind: "digital", bindings: [{ type: "button", control: { type: "key", code: KEY.R }, trigger: { kind: "hold", duration: 0.08 } }] },
        { name: "jump", kind: "digital", bindings: [{ type: "button", control: { type: "key", code: KEY.SPACE } }] },
      ],
    });
    const rt = new ActionMapRuntime(def);
    rt.update(0, frame({ keys: [KEY.R, KEY.SPACE] }), DT);
    rt.update(0, frame({ keys: [KEY.R, KEY.SPACE] }), DT);
    const capture = JSON.parse(JSON.stringify(rt.captureState()));

    const restored = new ActionMapRuntime();
    restored.restoreState(capture);
    expect(restored.isActive(0, "jump")).toBe(true);

    // The restored previous-frame baseline means the still-held keys do not
    // manufacture a fresh jump edge, while hold timing continues from the
    // captured fixed-timestep clock.
    restored.update(0, frame({ keys: [KEY.R, KEY.SPACE] }), DT);
    expect(restored.wasTriggered(0, "jump")).toBe(false);
    restored.update(0, frame({ keys: [KEY.R, KEY.SPACE] }), DT);
    restored.update(0, frame({ keys: [KEY.R, KEY.SPACE] }), DT);
    restored.update(0, frame({ keys: [KEY.R, KEY.SPACE] }), DT);
    expect(restored.wasTriggered(0, "hold")).toBe(true);
  });
});
