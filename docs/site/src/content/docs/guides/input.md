---
title: Input
description: DOM input capture, raw input forwarding, sim-canonical action maps, rebinding primitives, and MCP test injection
---

Input in DownDraft flows one way: the **renderer thread captures** keyboard
/mouse/controller state, writes it into the shared-memory input channel
each frame, and the **sim worker reads** that channel inside its tick.
Discrete UI input (menus, html-ui panels) never reaches the sim — it's
consumed on the renderer thread directly.

## Capturing input: createDomInputHandler

`createDomInputHandler` (`@downdraft/engine`) is the standard DOM input
capture — keyMap-driven held actions, mouse buttons and surface-space
coords, wheel accumulation, context-menu suppression, hot-reload-safe
`destroy()`, and the injection surface the MCP automation tools use:

```ts
import { createDomInputHandler } from "@downdraft/engine";

const input = createDomInputHandler({
  canvas: ctx.surface,             // legacy option name — pass the RenderSurface
  preset: "wasd",                  // a/d/w/s/arrows/space → left/right/up/down/jump
  keys: {
    "e": "use",                    // e.key → action name
    "code:KeyQ": "drop",           // "code:" prefix matches e.code (layout-independent)
  },
  onKeyPress: {
    "F6": () => toggleInspect(),   // edge-triggered, fires on OS repeats too
  },
  mouseCoords: "css",              // "css" (default) or "canvas" (backing-store px)
});

// once per frame, before reading:
input.update();
if (input.held.left)  { /* strafe */ }
if (input.held.jump)  { /* jump */ }
if (input.state.wheelDelta) { /* zoom */ }

// end of frame — clears edge sets and deltas:
input.state.endFrame();

// on hot-reload:
input.destroy();
```

Useful surface:

- `input.held` — named action flags (`held.left`, `held.jump`, …) recomputed
  from the keyMap; `input.isDown(action)` for point queries.
- `input.state` — the raw `InputState`: key codes (`state.keys`,
  `isKeyDown(code)`), `mouseX`/`mouseY`, `mouseButtons`, `mouseDeltaX`/`mouseDeltaY`,
  `wheelDelta`. `KEY` (`@downdraft/engine`) has the DOM keyCode constants.
- `input.mouseValid` — whether the pointer is over the surface.
- Options: `windowMouseMove`/`windowMouseUp` (track drags that leave the
  surface), `mouseCoords: "canvas"` (framebuffer-space coords for the
  sim — the literal keeps the legacy name),
  `preventDefaultKeys`, `suppressContextMenu`, `centerInitialMouse`.

For edge-triggered behavior prefer `onKeyPress` entries or the raw hooks
(`onKeyDown`, `onMouseDown`, `onWheel`, …) over polling edge state.

## Forwarding input to the sim worker

The input region of shared memory is **writer=renderer, reader=sim** — the
single-writer rule means the sim never writes it, and transients (wheel,
mouse deltas) are writer-owned values the reader consumes once per
sequence bump.

Renderer side, per frame:

```ts
import { InputBufferWriter, KEY } from "@downdraft/engine";

// in onReady — ctx.inputSAB comes from the worker host:
const writer = new InputBufferWriter(ctx.inputSAB!);
writer.init();
writer.setPlayerCount(1);

// each frame (e.g. in a beforeFrame hook):
input.update();
writer.setKey(0, KEY.W, input.held.up);
writer.setKey(0, KEY.A, input.held.left);
writer.setKey(0, KEY.SPACE, input.held.jump);
writer.setMousePos(0, input.state.mouseX, input.state.mouseY);
writer.setMouseButton(0, 0, input.state.mouseButtons.has(0));
writer.setMouseDelta(0, input.state.mouseDeltaX, input.state.mouseDeltaY);
writer.setWheel(0, input.state.wheelDelta);
writer.incrementSequence();
input.state.endFrame();
```

Sim side, in `createSimWorker`:

```ts
import { createSimWorker, InputBufferReader, KEY } from "@downdraft/engine";

let inputReader: InputBufferReader;

createSimWorker({
  fixedDt: 1 / 60,
  onInit(sab, control, inputSab) {
    inputReader = new InputBufferReader(inputSab);
  },
  onTick(dt, ctx) {
    if (inputReader.isKeyDown(0, KEY.W)) { /* move forward */ }
    const { dx, dy } = inputReader.consumeMouseDelta(0);  // once per publish
    const wheel = inputReader.consumeWheel(0);
    const { x, y } = inputReader.getMousePos(0);
  },
});
```

`consumeWheel`/`consumeMouseDelta` yield each written value exactly once
per writer sequence bump; the level-style getters (`isKeyDown`,
`getMousePos`, `isMouseDown`) always read current state. The `InputChannel`
layout supports up to 4 player slots, controller axes/buttons, look
angles, camera zoom, and builder state — see the exported `INP`/`INP_FLAG`
constants. Apps with bespoke layouts write their own region through
`SimWorkerHost.writeInput`/`writeInputF32` instead.

## Unified action maps (sim-canonical)

`InputMapping`/`InputContextRouter` are the older keyboard-only polling
helpers. For new gameplay input use the action-map layer: bindings are plain
JSON, input contexts and rebinding commands replicate into the sim worker,
and actions are evaluated there at the fixed timestep. This keeps digital
edges, hold/tap timing, rollback snapshots, and multiplayer player slots in
the simulation rather than tying them to renderer frame rate.

### Forward raw input once per renderer frame

`ActionInputPlayerRouter` owns the canonical per-player raw-input fields,
routes device ownership explicitly, and correctly clears released keys/buttons.
A player may own keyboard/mouse, a controller slot, or both:

```ts
import {
  ActionInputPlayerRouter,
  InputBufferWriter,
  actionFrameFromInputState,
} from "@downdraft/engine";
import { getHostControllerReader } from "@downdraft/engine/libraries/controller";

const rawWriter = new InputBufferWriter(ctx.inputSAB!);
rawWriter.init();
rawWriter.setPlayerCount(2);
const inputRouter = new ActionInputPlayerRouter(rawWriter, 2);
inputRouter.setAssignment(0, { keyboardMouse: true, controllerSlot: 0 });
inputRouter.setAssignment(1, { controllerSlot: 1 });
const controllerReader = getHostControllerReader();

// once per renderer frame, after input.update():
inputRouter.write(
  actionFrameFromInputState(input.state),
  (slot) => controllerReader?.readSlot(slot) ?? null,
);                              // increments the input sequence once
input.state.endFrame();
```

Assignments can be split further for local multiplayer: `keyboard`/`mouse`
route the halves independently, `keyboardKeys` allows only a key subset
(WASD for player 0, arrows for player 1), and `mouseButtons` does the same
for buttons. Because raw state is routed before evaluation, one global action
map can still contain keyboard and controller alternatives without one
player's device moving another player.

Use `ActionInputBufferWriter` directly for a single-player/custom pipeline.
Do not mix these writers with ad-hoc writes to the same fields (`setKey`,
`writePadToInput`, …) — ownership is how released bits are cleared correctly.
Apps with custom routing can still write the lower-level channel themselves;
the action evaluator only needs the resulting raw state.

### Define and replicate the map

```ts
import { defineActionMap, KEY, ActionMapReplication } from "@downdraft/engine";

let actions = defineActionMap({
  actions: [
    {
      name: "jump",
      kind: "digital",
      contexts: ["gameplay"],
      bindings: [
        { type: "button", control: { type: "key", code: KEY.SPACE } },
        { type: "button", control: { type: "controllerButton", button: 0 } },
      ],
    },
    {
      name: "interact",
      kind: "digital",
      contexts: ["gameplay"],
      bindings: [{
        type: "button",
        control: { type: "key", code: KEY.E },
        trigger: { kind: "tap", maxDuration: 0.25 },
      }],
    },
    {
      name: "quickSave",
      kind: "digital",
      bindings: [{
        type: "button",
        control: { type: "key", code: KEY.S },
        modifiers: [{ type: "key", code: KEY.CTRL }],
      }],
    },
    {
      name: "move",
      kind: "axis2",
      contexts: ["gameplay"],
      bindings: [
        { type: "axis2", source: { type: "controllerStick", xAxis: 0, yAxis: 1 }, deadzone: 0.18 },
        {
          type: "axis2",
          source: {
            type: "digitalPad",
            up: { type: "key", code: KEY.W },
            down: { type: "key", code: KEY.S },
            left: { type: "key", code: KEY.A },
            right: { type: "key", code: KEY.D },
          },
        },
      ],
    },
    {
      name: "lookX",
      kind: "axis",
      contexts: ["gameplay"],
      bindings: [
        { type: "axis", source: { type: "controllerAxis", axis: 2 }, deadzone: 0.15, scale: 1.8 },
        { type: "axis", source: { type: "mouseDelta", axis: "x" }, scale: 0.02 },
      ],
    },
  ],
});

// After the sim worker is ready (commands sent before start are not queued).
// The standard SimWorkerHost structurally satisfies the command sink.
const replication = new ActionMapReplication(simWorkerHost);
replication.replaceDefinition(actions);
replication.setContexts(0, ["gameplay"]);
```

Definitions are versioned JSON. Persist them with your app settings using
`serializeActionMapDefinition` / `parseActionMapDefinition`. Replacement and
rebinding commands are structurally validated; once the replication helper has
seen the current definition it also rejects hard duplicate-binding conflicts
synchronously, while worker-side validation remains authoritative.

### Evaluate in the sim worker

The worker handler queues action-map commands and applies them at the next
tick boundary. Chain the return value with your own command handler:

```ts
import {
  ActionInputFrameReader,
  ActionMapRuntime,
  InputBufferReader,
  createSimWorker,
} from "@downdraft/engine";

const actionMap = new ActionMapRuntime();
let inputFrames: ActionInputFrameReader;

createSimWorker({
  fixedDt: 1 / 60,
  onInit(_sab, _control, inputSab) {
    inputFrames = new ActionInputFrameReader(new InputBufferReader(inputSab));
  },
  onCommand(cmd) {
    if (actionMap.handleCommand(cmd)) return;
    // handle app-specific commands here
  },
  onTick(dt) {
    actionMap.update(0, inputFrames.read(0), dt);

    if (actionMap.wasTriggered(0, "jump")) { /* edge */ }
    if (actionMap.isActive(0, "quickSave")) { /* held chord */ }
    const move = actionMap.axis2(0, "move");
    const lookX = actionMap.axis(0, "lookX");
  },
});
```

Digital triggers include `down`, `pressed`, `released`, `tap`, `doubleTap`,
`hold`, chords (`modifiers`), and ordered `sequence` bindings. `down` remains
active while held; `pressed`, `released`, taps, double-taps, and sequences are
momentary recognition states. `hold` becomes active only after its duration.
`isActive` is the continuous trigger level; `wasTriggered` is the one-tick
recognition event; `wasReleased` is the composite active→inactive transition.

Axes support dead zones, inversion, scaling, clamping, digital pairs/pads,
mouse delta, wheel, analog sticks, and unit-vector normalization. Controller
buttons 0–63 round-trip through the canonical input channel.

### Rebinding and prompt primitives

The engine deliberately does not impose a rebinding screen. Use the headless
pieces:

```ts
import {
  InputBindingCapture,
  actionFrameFromInputState,
  actionMapDefinitionWithBindings,
  detectBindingConflicts,
  mergeControllerSnapshot,
  serializeActionMapDefinition,
} from "@downdraft/engine";

// axis2:true makes stick/mouse captures return whole-vector sources; leave it
// false for scalar-axis rows.
const capture = new InputBindingCapture({ axisThreshold: 0.5 });
capture.start();

// once per renderer frame while the rebinding row is armed (merge the pad
// assigned to the player whose binding is being edited):
const captureFrame = mergeControllerSnapshot(
  actionFrameFromInputState(input.state),
  controllerReader?.readSlot(0) ?? null,
);
const hit = capture.update(captureFrame);
if (hit?.type === "digital") {
  const bindings = [{ type: "button" as const, control: hit.control }];
  try {
    // Throws on malformed bindings and hard duplicate conflicts.
    const next = actionMapDefinitionWithBindings(actions, "jump", bindings);
    // Subset shadowing is a warning, so the UI can ask for confirmation.
    const warnings = detectBindingConflicts(next).filter((c) => c.severity === "warning");
    if (warnings.length === 0 || confirmRebindingWarnings(warnings)) {
      replication.setActionBindings("jump", bindings);
      actions = next;
      persistSettings({ inputMap: serializeActionMapDefinition(next) });
    }
  } catch (err) {
    showRebindingError(err);
  }
}
```

`describeDigitalControl` returns device/label/token metadata for prompts.
`glyphForDigitalControl` in `@downdraft/engine/libraries/controller` resolves
standard controller buttons to the connected pad family's glyph naming
(`a`/`cross`/`b`, shoulder names, and so on). Player-to-device ownership is
explicit through `ActionInputPlayerRouter` assignments (or an app-specific
router); the action evaluator reads whichever raw state lands in each player
slot.

For rollback or session snapshots, include `actionMap.captureState()` in the
sim state and pass it to `actionMap.restoreState()` before replaying input;
it preserves contexts, edge baselines, and in-progress tap/hold/sequence
state. Input itself remains owned by the input transport/recording layer.

## MCP test injection

The same input handler doubles as the test-input surface.
`createStandardAutomationTools` (see [MCP & Automation](/guides/mcp/))
accepts it as the `input` injector — it structurally satisfies
`StandardInputInjector` — and the `inject_input` tool then feeds synthetic
frames through `input.injectInput(frame)`:

```ts
createStandardAutomationTools({
  // ...
  input: () => inputHandler,   // the createDomInputHandler instance
});
```

```bash
draft mcp call inject_input '{"keys":["W"],"frames":30}'      # hold W 30 frames
draft mcp call inject_input '{"leftMouse":true,"mouseDx":40}' # click + drag
draft mcp call clear_injected_input
```

Injected frames are applied by `input.update()` and count down
`framesRemaining` each frame, then release — and releasing never drops a
key the real user is physically holding. Because injection lands in the
same `InputState` real events write, the downstream path (SAB forward, sim
read) is identical in tests and production: MCP-driven playtesting
exercises the real input pipeline. Discrete key/click automation is also
available as `dispatch_key`/`dispatch_click`, which synthesize DOM-level
events instead.

## UI input is separate

html-ui panels subscribe to the renderer's priority-ordered input bus and
consume the pointer/wheel/key events that target them — but raw DOM
listeners can still observe the same events, so gate sim-bound input with
`isPointerOverUI(x, y)` (`@downdraft/engine/modules/html-ui`): clicks on a
panel shouldn't also mine/fire/select in the world. See
[HTML UI](/guides/html-ui/).
