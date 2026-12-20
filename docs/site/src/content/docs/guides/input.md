---
title: Input
description: DOM input capture with createDomInputHandler, forwarding input to the sim worker, and MCP test injection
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
