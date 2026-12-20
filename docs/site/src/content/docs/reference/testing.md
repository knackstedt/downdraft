---
title: Testing & Automation
description: MCP automation harness, e2e smoke specs, deterministic mode, env vars, gotchas
---

## MCP automation harness

Apps register a renderer-side MCP automation harness wired to the
in-process MCP HTTP endpoint, built on `createStandardAutomationTools()` —
exposing the standard tool set plus app-specific tools without importing
the Node-only `@downdraft/engine/mcp` server bundle into the renderer.
Injected input is merged with real input in `processInput()` so the app
loop can't tell human from test.

The app's MCP HTTP transport (`packages/engine/mcp/src/http-transport.ts`)
supports both Streamable HTTP and HTTP+SSE, binds to loopback only, and by
default uses an **ephemeral OS-assigned port** so multiple app instances
never collide. Auth is on by default: the endpoint exposes input injection,
state writes, and a REPL, so a bearer token is required even on loopback —
trusted clients discover it via the mode-0600 `<pid>.token` file. Opt out
with `mcp.requireAuth: false` or `MCP_AUTH=0`.

**The endpoint is dev/test infrastructure only** — `draft release` defines
`__DD_MCP_STRIP__` so it is compiled out of distributed binaries;
`--mcp` retains it (still runtime-gated).

### Instance discovery

Each running app writes `~/.downdraft/port/<pid>` (content = the bound port
number; `<pid>.token` holds the bearer token when auth is required).
`AppClient.connect()` / `draft mcp` / the stdio bridge all read this
directory, prune dead-PID files, and connect to the newest live instance.
An app that registers `createMcpModule({ transport: "http" })` additionally
serves the full editor toolset (`MCPServer` — tools + resources + prompts)
on a second port, advertised as `<pid>.editor` (+ `<pid>.editor.token`);
reach it with `draft mcp --editor` or `AppClient.connect({ endpoint:
"editor" })`.

Discovery/selection env vars (full env reference:
[Configuration](/reference/configuration/)):

| Variable | Purpose |
|---|---|
| `MCP_APP_ID` | Narrow to instances of a specific app (matches the userData dir basename, e.g. `downdraft-my-app`) |
| `MCP_PID` | Connect to a specific PID |
| `DOWNDRAFT_MCP_URL` / `MCP_HTTP_URL` | Explicit URL override — skips discovery (used by the e2e harness and `draft mcp run`) |
| `DOWNDRAFT_MCP_ENDPOINT` | `editor` — connect to the editor endpoint instead of the automation endpoint |
| `DOWNDRAFT_MCP_TOKEN` / `MCP_TOKEN` | Bearer token override for clients |
| `MCP_EDITOR_PORT` | Pin the editor endpoint's port (default ephemeral) |

### Connecting an MCP client

Local MCP clients (IDE integrations) typically use stdio, so `draft mcp
stdio` forwards newline-delimited JSON-RPC messages from stdin/stdout to
the app's HTTP endpoint:

1. Start the app: `cd my-app && DOWNDRAFT_GPU=swiftshader DOWNDRAFT_DETERMINISTIC=1 draft dev`
2. The MCP config runs `draft mcp stdio`.
3. The bridge discovers the port from `~/.downdraft/port/<pid>` and forwards `initialize`, `tools/list`, `tools/call` to `http://localhost:<port>/mcp`.
4. Notifications (messages without an `id`, like `notifications/initialized`) are silently dropped — they must not receive a response.
5. The proxy handler wraps errors in the `result` field; the bridge detects `result.error` and converts it to a proper MCP `error` response.

**Multiple instances:** each app gets its own ephemeral port and PID file.
Clients connect to the newest by default; use `--app-id`/`--pid` (or
`MCP_APP_ID`/`MCP_PID`) to target a specific instance.

### Programmatic client (`@downdraft/engine/mcp/client`)

The single implementation of discovery + handshake + envelope unwrapping —
used by `draft mcp`, the stdio bridge, and the e2e harness. Node- and
Bun-compatible.

```ts
import { AppClient, launchApp } from "@downdraft/engine/mcp/client";

const client = await AppClient.connect();          // PID-file discovery
const tools = await client.listTools();
const state = await client.callJson("get_world_state");
await client.screenshot("shot.png");

const app = await launchApp({ app: "my-app", deterministic: true });
await app.client.callText("get_player_state");
await app.kill();                                   // process-tree kill
```

**One-shot shell access:** `draft mcp` calls app MCP tools directly from
bash. Output contract: payload on stdout, diagnostics on stderr, text
capped at `--max-bytes` (256 KiB), image blocks never inline — `--out
<file>` writes them to disk, `--json` prints the raw envelope with `data`
elided to `{bytes}`. See the [CLI reference](/reference/cli/) for the full
`draft mcp` action/flag list.

## Running e2e tests

### `draft test`

`draft test` (`packages/cli/src/test.ts`) sets `DOWNDRAFT_DETERMINISTIC=1`
(fixed seed, paused render loop, no autosave), `DOWNDRAFT_GPU=swiftshader`
(`--renderer=cpu`, the default) or `hardware` (`--renderer=gpu`),
`DOWNDRAFT_AUTOMATION=1`, and `DOWNDRAFT_HEADED`/`DOWNDRAFT_HEADLESS`
depending on `--headed`, then spawns `bun test <spec>`. It does **not**
launch the app or wait for the MCP endpoint itself — that is the spec's
job (via the harness). The default smoke specs
(`tests/e2e/<app>-smoke.spec.ts`) use the in-app MCP RPC harness to launch
and drive the app, but `--spec` can point at any `bun:test` file — the MCP
harness is not required.

```bash
# CPU rendering (SwiftShader, headless) — default, for CI
draft test --app=my-app

# Hardware GPU
draft test --app=my-app --renderer=gpu

# Show the window while testing (useful for debugging)
draft test --app=my-app --headed
```

Spec resolution order when `--spec` is omitted:
`tests/e2e/<app>-smoke.spec.ts` in the monorepo →
`tests/e2e/external/<app>-smoke.spec.ts` → the app's own
`tests/e2e/<app>-smoke.spec.ts`.

### Engine-repo scripts

From the root `package.json` — note both `draft:test` aliases are
identical (`--renderer` defaults to `cpu`, i.e. SwiftShader):

| Script | Command |
|---|---|
| `test` | `bun test --isolate` over `packages/` + `tests/integration/` with the `downdraft-source` condition |
| `draft:test` / `draft:test-cpu` | `draft test --app=packaging-smoke` (SwiftShader + deterministic) |
| `test:e2e` / `test:e2e:local` | raw `bun test` of the packaging-smoke spec — inherits the ambient env |
| `test:e2e:headless` | same spec with `DOWNDRAFT_GPU=swiftshader` forced |

The external-app specs under `tests/e2e/external/` require a local clone
under `games/<name>` (apps are separate repositories). A self-contained
e2e path exists for contributors: `bun test
--conditions=downdraft-source tests/e2e/packaging-smoke-smoke.spec.ts`
launches the tracked `dev/apps/packaging-smoke` fixture headless and
asserts its worker/asset pipeline completes; `.github/workflows/packaging.yml`
exercises the full package matrix against the same fixture.

## Harness mechanics

`tests/e2e/harness.ts` is a thin spec-facing wrapper over
`launchApp`/`AppClient` from `@downdraft/engine/mcp/client`:

- **Launch:** `launchApp()` spawns `bun <entry>` (`dev/apps/<app>`,
  `games/<app>`, or cwd resolution) with `MCP_PORT`, `MCP_TIMEOUT_MS`,
  `DOWNDRAFT_GPU` (default `auto`), `DOWNDRAFT_AUTOMATION=1`, and
  `DOWNDRAFT_HEADLESS`/`DOWNDRAFT_HEADED`. Inside the engine repo it adds
  `--conditions=downdraft-source` so specs run against workspace TypeScript
  source rather than stale `dist/` output.
- **Readiness:** polls the token/PID files, then waits for the MCP
  endpoint to serve tools before returning.
- **Dynamic ports:** a free port is allocated by binding port 0
  (`findFreePort()`), enabling parallel spec execution. Specs read it from
  `process.env.MCP_PORT` when set.
- **Process cleanup:** kills the entire process group —
  `process.kill(-pid, SIGTERM)` with a SIGKILL fallback after 5s, plus a
  `/proc` descendant sweep for helpers that escaped the group.
- **Retry logic:** `callToolWithRetry()` retries MCP operations on
  transport errors (connection refused, timeouts) with exponential
  backoff. Tool-level errors (`isError: true`) are not retried.
- **Error capture:** console output is scanned for JS error patterns and
  exposed via `app.getConsoleErrors()`.

**Automation frame marker:** any process launched by the harness
(`launchApp`, `draft test`, `draft mcp run` — anything setting
`DOWNDRAFT_AUTOMATION`/`DOWNDRAFT_HEADLESS`/`DOWNDRAFT_HEADED`) composites
a magenta frame border plus an "AUTOMATION" chip over every frame. The
marker is drawn into the surface itself, so it shows in headed windows AND
in `capture_screenshot` output — a slow software-rendered harness frame is
never mistaken for a real performance regression. Pass
`DOWNDRAFT_AUTOMATION=0` in the launch env to suppress it (e.g.
visual-regression captures that must stay pixel-clean).

**Headless / CI without a display:** the CLI auto-detects a missing
`DISPLAY` and wraps in `xvfb-run` if available (`sudo apt install xvfb`).
winit still needs an X server even when the window is unmapped; wgpu
renders to the window surface via the software adapter when
`DOWNDRAFT_GPU=swiftshader`.

**Build mode:** `draft release --stage=build` (or `--build-only`) compiles
the native binary without packaging.

## Verifying correctness — checking for JS errors

**Do NOT rely solely on test pass/fail.** The e2e tests drive the app
through MCP tool calls and assert on returned state, but uncaught JS
errors in the app process (uncaught Promise rejections, TypeError from
polyfill gaps) will NOT cause test failures unless explicitly checked:

```ts
it("no uncaught JS errors during the test run", async () => {
  await sleep(500); // wait for pending async errors to surface
  const errors = app!.getConsoleErrors();
  if (errors.length > 0) console.error("Console errors:\n" + errors.join("\n"));
  expect(errors).toEqual([]);
});
```

When verifying changes, always:

1. Run `bun run tsc` — type-check the web and node configs
2. Run the e2e test with `DOWNDRAFT_GPU=swiftshader` (CPU rendering for CI)
3. Grep the full test output for error patterns:
   `grep -E "Uncaught|TypeError|ReferenceError|WrongDocumentError|is not a function|is not defined" <test-log>`
4. Do NOT ignore errors that appear "during teardown" — they may indicate
   real bugs (e.g. uncaught Promise rejections from `requestPointerLock()`)

Common false positives to filter out: GTK module warnings, WebSocket
connection failures during teardown, Vulkan/ICD loader chatter.

## Gotchas

- **MCP port conflicts**: ports are ephemeral by default, so this only
  bites if you pinned `--port`. Find the stuck instance via `draft mcp
  instances` / `~/.downdraft/port/`, free it with `fuser -k <port>/tcp`, or
  kill only that app instance — do NOT use a generic `pkill -9 bun` (it
  kills unrelated Bun processes, including other agents' work).
- **Save store hangs in test environments**: `createSaveStore()` can hang
  when OPFS is not available. Register the MCP harness BEFORE the save
  store init so e2e tests can connect.
- **`requestPointerLock()` may return a Promise**:
  `RenderSurface.requestPointerLock?()` is typed `Promise<void> | void` —
  when it returns a promise it can reject (detached surface, ESC
  cooldown). Always `.catch()` the return value.
- **Shared WASM state in tests**: run `bun test` with `--isolate` —
  without it, module/GC state shared across spec files corrupts the rapier
  WASM instance mid-step (this is why the root `test` script sets it).

## Environment variables

The consolidated env var reference — GPU adapter policy, deterministic
mode, headed/headless, automation marker, MCP auth/discovery — lives in
[Configuration](/reference/configuration/). Harness-relevant quick list:

| Variable | Set by | Purpose |
|---|---|---|
| `DOWNDRAFT_DETERMINISTIC` | `draft test` (default on) | Fixed seed, paused render loop, no autosave, no devtools dialogs |
| `DOWNDRAFT_GPU` | `draft test` / harness | `swiftshader` \| `hardware` \| `auto` adapter selection |
| `DOWNDRAFT_HEADLESS` / `DOWNDRAFT_HEADED` | `draft test` / harness | Unmapped vs visible window (headed wins) |
| `DOWNDRAFT_AUTOMATION` | harness launches | Automation frame marker; `0` opts out |
| `MCP_PORT` / `MCP_TIMEOUT_MS` | `draft test` / harness | Endpoint port (default ephemeral) / round-trip timeout |
| `MCP_AUTH` | user | `0` disables bearer-token auth on the transport |
| `DISPLAY` | environment | Absent → `draft test` wraps in `xvfb-run` |

## Why not a WebGL2 fallback?

The engine relies on WebGPU-specific features (bindless
`texture_2d_array`, storage buffers, compute passes, GBuffer MRT). A WebGL2
renderer would be a second, incompatible implementation. For testing, we
instead use SwiftShader's Vulkan backend to run the unmodified WebGPU
pipeline in software, and inject input through the renderer so the MCP
harness never has to manipulate pointer lock or raw GPU output.
