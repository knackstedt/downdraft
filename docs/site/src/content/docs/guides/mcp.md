---
title: MCP & Automation
description: MCP endpoints for AI agents and test automation — the app automation endpoint vs the editor endpoint
---

DownDraft exposes MCP (Model Context Protocol) surfaces in two distinct
roles, and they're easy to confuse:

| | **Automation endpoint** | **Editor endpoint** |
|---|---|---|
| Purpose | Test automation + scripted verification of a running app | AI-driven scene/asset authoring against the live world |
| Present when | Always, in dev/test runs of any app using the standard harness | Only when the app registers `createMcpModule()` |
| Toolset | Small, app-oriented: screenshots, input injection, state reads, inspectables | Full engine toolset: scenes, entities, materials, physics, build, … |
| Discovery file | `~/.downdraft/port/<pid>` | `~/.downdraft/port/<pid>.editor` |
| Reached via | `draft mcp <action>` | `draft mcp --editor <action>` |

Both speak JSON-RPC over HTTP on 127.0.0.1 and both can be bridged to stdio
for classic MCP clients (`draft mcp stdio` / `draft mcp --editor stdio`).

## The automation endpoint

Every app booted through the standard harness exposes an in-process
automation endpoint for testing and scripted verification. Each instance
writes `~/.downdraft/port/<pid>` with its bound port (plus a bearer-token
file); clients discover the newest live instance automatically.

The standard tool set comes from `createStandardAutomationTools`
(`@downdraft/engine/app/main`) — apps register it with their state
providers and add their own tools via `extraTools`:

```ts
import { createAppMcp, jsonResult } from "@downdraft/engine/app/main";

export const appModule: AppModule = {
  // ...
  mcp: (ctx) =>
    createAppMcp({
      appId: "downdraft-myapp",            // server name becomes `<appId>-automation`
      surface: () => ctx.surface,
      renderOnce: () => ctx.renderer.renderOnce?.(),
      input: () => inputHandler,           // the createDomInputHandler instance
      getPlayerState: (i) => readPlayer(i),
      getWorldState: () => readWorld(),
      getUiState: () => useAppStore.getState(),
      tools: [                             // app-specific tools
        {
          def: { name: "my_tool", description: "…", inputSchema: { type: "object", properties: {} } },
          handler: () => jsonResult({ ok: true }),
        },
      ],
    }),
};
```

`createAppMcp` is a convenience wrapper — it builds the standard tool set
via `createStandardAutomationTools` and serves it through
`createMcpHarness`. Use those directly when you need a custom server name
or nonstandard wiring.

Standard tool categories — run `draft mcp tools` against a live app for
the exact list (including app-specific additions) and
`draft mcp tools --schema <tool>` for one tool's input schema:

- **Capture**: `capture_screenshot`
- **Input injection**: `inject_input`, `clear_injected_input`,
  `dispatch_key`, `dispatch_textinput`, `dispatch_type`, `dispatch_click`,
  `dispatch_drag` (see [Input](/guides/input/))
- **Clipboard**: `clipboard_read`, `clipboard_write`
- **Synchronization**: `wait_for_condition`, `set_test_state`
- **State reads**: `get_player_state`, `get_world_state`, `get_ui_state`
- **DOM inspection**: `get_element_bounds`, `inspect_dom`, `get_element_style`
- **Inspectables**: `inspectable_list`, `inspectable_get`, `inspectable_set` —
  semantic state read/write when the app registers an inspectable registry

### Talking to it

```bash
draft mcp instances                      # list live app instances
draft mcp tools                          # list tools (name + description)
draft mcp call get_world_state           # call a tool, JSON args optional
draft mcp screenshot shot.png            # capture_screenshot → file
draft mcp run verify.ts --app my-app     # launch app → run script → kill
draft mcp stdio                          # stdio→HTTP bridge for MCP clients
```

```ts
import { AppClient, launchApp } from "@downdraft/engine/mcp/client";

const app = await launchApp({ app: "my-app", deterministic: true });
const state = await app.client.callJson("get_world_state");
await app.client.screenshot("shot.png");
await app.kill();
```

`draft mcp` prints tool text output to stdout (capped at `--max-bytes`,
default 256 KiB); image/binary blocks are never inlined — pass `--out
<file>` or `--json`.

### In packaged builds

The endpoint is dev/test infrastructure: `draft release` strips it from
distributed binaries by default (dead-code-eliminated via a compile-time
define). `--mcp` retains it in the package, still runtime-gated by
`DOWNDRAFT_MCP=1`.

## The editor endpoint

`createMcpModule()` (`@downdraft/engine/modules/mcp`) hosts the full editor
toolset inside a running app, backed by the live world via
`EngineContext.fromApp`. It is a separate server with a separate port,
alongside and independent of the automation endpoint.

Tool families (each a group of related tools): **scene, entity, component,
material, mesh, animation, lighting, camera, physics, audio, script, asset,
debug, checkpoint, inspect, build** — e.g. `create_scene`, `spawn_entity`,
`get_scene_info`, `profile_frame`, checkpoint undo/redo. Resources expose
read-only live data (scene tree, entity state, performance, GPU info, asset
inventory, checkpoint list), and prompt templates guide agents through
common tasks. Run `draft mcp --editor tools` for the concrete list.

```bash
draft mcp --editor tools                          # editor toolset
draft mcp --editor call get_scene_info            # live-world scene info
draft mcp --editor stdio                          # stdio→HTTP bridge to the editor endpoint
draft mcp --editor instances                      # instances advertising an editor endpoint
```

```ts
const client = await AppClient.connect({ endpoint: "editor" }); // or DOWNDRAFT_MCP_ENDPOINT=editor
```

The module's `transport` selects how it serves:

- `"http"` — `McpHttpTransport` direct mode on a second loopback port,
  advertised as `~/.downdraft/port/<pid>.editor` (+ token file), reachable
  with the `--editor` flag. `MCP_EDITOR_PORT` pins the port (default:
  ephemeral OS-assigned).
- `"stdio"` (default) — newline-delimited JSON-RPC on the process's own
  stdin/stdout: classic spawn-as-an-MCP-process mode.

## Telemetry tools

The editor toolset's debug family includes `profile_frame` (per-system/GPU
timings and draw calls for the current frame) and `get_telemetry`
(per-thread GC, memory, and CPU metrics over a window). These reflect the
telemetry the app actually collects — collection is a runtime feature, not
free magic: `AppRenderer` records frame stats by default and apps shipping
production builds that never surface telemetry can pass
`enableTelemetry: false` to skip the per-frame recording overhead.

## Further reading

The MCP-driven testing workflow (env vars, deterministic mode, harness
layout, gotchas) is documented in
[Testing & Automation](/reference/testing/).
