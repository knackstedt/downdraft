---
title: Porting to the App Surface
description: Migration reference for the Game* → App* rename, with an adoption checklist for the desktop-app features
---

DownDraft's public surface was renamed from `Game*` to `App*` in a single
breaking release (no compatibility aliases). This page is the migration
reference: a rename map for the mechanical part, then a checklist for
adopting the desktop-app capabilities the rename shipped with. Feature
details are intentionally not repeated here — follow the links into
[Desktop Applications](/guides/desktop-apps/) and
[App Modules](/guides/app-modules/).

## Rename map

### App model & boot

| Old | New |
| --- | --- |
| `GameModule` | `AppModule` |
| `GameContext` | `AppContext` |
| `GameSimWorker` | `SimWorker` |
| `GameUiHandle` | `UiHandle` |
| `GameSaveConfig` / `GameSaveSource` | `SaveConfig` / `SaveSource` |
| `startGame` | `startApp` |
| `bootstrapGame` / `BootstrapGameOptions` | `bootstrapApp` / `BootstrapAppOptions` |
| `createGameMcp` / `GameMcpOptions` | `createAppMcp` / `AppMcpOptions` |
| `runNativeGameModule` / `RunNativeGameModuleOptions` | `runNativeAppModule` / `RunNativeAppModuleOptions` |
| `startNativeGame` / `NativeGameOptions` | **deleted** — use `runNativeAppModule` or `createNativeHost` |
| `app/src/main/game-module.ts` | `app/src/main/app-module.ts` |
| `native-game-module.ts` | `native-app-module.ts` |
| `src/game-module.ts` (in projects) | `src/app-module.ts` |

### Renderer & loop

| Old | New |
| --- | --- |
| `GameRenderer` | `AppRenderer` |
| `GameRendererLike` | `AppRendererLike` |
| `GameRendererConfig` | `AppRendererConfig` |
| `GameLoop` / `GameLoopConfig` / `GameLoopStats` | `UpdateLoop` / `UpdateLoopConfig` / `UpdateLoopStats` |
| `GameWorld` | `AppWorld` |
| `GameBridge` (blitz-ui native) | `AppBridge` |
| `IGameDevToolsExtension` | `IAppDevToolsExtension` |

### Stores & saves

| Old | New |
| --- | --- |
| `BaseGameStoreState` / `GameStoreState` | `BaseAppStoreState` / `AppStoreState` |
| `createBaseGameStoreState` / `BaseGameStore` | `createBaseAppStoreState` / `BaseAppStore` |
| `createGameSaveSystem` / `GameSaveSystem(Options)` | `createSaveSystem` / `SaveSystem(Options)` |
| `HostAPI.saveGameState` / `loadGameState` / `deleteGameState` | `saveState` / `loadState` / `deleteState` |
| `SimBridge.pauseGame` / `resumeGame` / `resetGame` | `pauseSim` / `resumeSim` / `resetSim` |
| `hostServices.api.saveGame` / `loadGame` | `save` / `load` |
| `stores/game-store.ts`, `save/game-save-system.ts` | `stores/app-store.ts`, `save/save-system.ts` |

### Controller (was gamepad)

| Old | New |
| --- | --- |
| `@downdraft/engine/libraries/gamepad` | `@downdraft/engine/libraries/controller` |
| `GamepadLib` / `GamepadHub` / `GamepadSource` | `ControllerLib` / `ControllerHub` / `ControllerSource` |
| `GamepadDevice*` / `GamepadSnapshot` | `ControllerDevice*` / `ControllerSnapshot` |
| `SabGamepadSource` / `SysfsGamepadEnricher` | `SabControllerSource` / `SysfsControllerEnricher` |
| `GamepadDevicesChannel` / `Reader` / `HostMetaWriter` | `ControllerDevices*` |
| SAB channel `"gamepad-devices"` | `"controller-devices"` |
| `platform-native/src/gamepad` | `platform-native/src/controller` |
| `native-gamepad` crate (`downdraft_gamepad`) | `native-controller` (`downdraft_controller`) |
| `__ddGamepad` / `DOWNDRAFT_NO_GAMEPAD` | `__ddController` / `DOWNDRAFT_NO_CONTROLLER` |

The `dd_pad_*` FFI symbol names are unchanged.

### MCP client & tooling

| Old | New |
| --- | --- |
| `GameClient` / `GameInstance` / `GameClientOptions` | `AppClient` / `AppInstance` / `AppClientOptions` |
| `LaunchGameOptions` / `LaunchedGame` | `LaunchAppOptions` / `LaunchedApp` |
| `launchGame` / `listGameInstances` / `discoverGameInstance` | `launchApp` / `listAppInstances` / `discoverAppInstance` |
| `EngineContextFromGameOptions` | `EngineContextFromAppOptions` |
| `getGameInfo` / `formatGamesList` | `getAppInfo` / `formatAppsList` |

### CLI

| Old | New |
| --- | --- |
| `--game` / `-g` | `--app` / `-a` |
| `--games` | `--apps` |
| `draft mcp --app <name>` | `draft mcp --app-id <id>` (the launch name took over `--app`) |
| `scripts/link-games.mjs` | removed — apps install `@downdraft/*` from npm (use `bun link` for unpublished engine changes) |
| `draft new --template gamemodule` | `draft new --template appmodule` |
| `DD_GAME_DIR` | `DD_APP_DIR` |
| `resolveGameDir` / `findGameDirUpward` / `isGameDir` / `readGameConfig` | `resolveAppDir` / `findAppDirUpward` / `isAppDir` / `readAppConfig` |

Project dirs resolve `dev/apps/<name>` inside the engine repo, or any
standalone app repo outside it.

### Preserved on purpose

`navigator.getGamepads`, `XRInputSource.gamepad`, `GamepadEvent`,
gilrs/winit type names, `GameCube`/`GameActivity`, game-domain data fields
(`gameOver`, `gameplay`), and the MCP *tool* names (`get_player_state`,
`inject_input`, …) kept their vocabulary — they're web/platform names, not
ours.

## Adoption checklist

Renames get the project compiling; these steps adopt the new capabilities.
`dev/apps/desktop-demo` in the engine repo is the reference app for every
row, driven end-to-end by `tests/e2e/desktop-demo-smoke.spec.ts`.

| App | Neutral rename | `appId` + `downdraft.paths`/`settings` | Window model (`AppWindow`, close veto) | `setMenu` + in-window fallback | Tray (`downdraft.tray`) | `onSecondInstance` | `damageOnly` render | `DD_DIALOGS_MOCK` in tests |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| anableps | ☐ | ☐ | ☐ | ☐ | ☐ | ☐ | ☐ | ☐ |
| salticus | ☐ | ☐ | ☐ | ☐ | ☐ | ☐ | ☐ | ☐ |
| cruiser | ☐ | ☐ | ☐ | ☐ | ☐ | ☐ | ☐ | ☐ |

What each column means:

1. **Neutral rename** — the mechanical rename map above is fully applied.
2. **`appId` + paths/settings** — `runNativeAppModule(module, { title, appId })`
   passes a unique `appId` (e.g. `downdraft-myapp`); `desktopAppId` supplies
   a distinct Linux desktop-file identity when the packaged id differs.
   Storage uses `downdraft.paths` (`configDir`/`dataDir`/`cacheDir`) and
   `downdraft.settings` instead of hand-rolled files. Details:
   [App Modules](/guides/app-modules/), [Desktop Applications](/guides/desktop-apps/).
3. **Window model** — runtime window control goes through `AppWindow`
   (`primary()`/`list()`/`create()`); close semantics use
   `closePolicy` + the `onCloseRequest` veto rather than ad-hoc close
   handling.
4. **Menus** — `downdraft.setMenu(model)` with the kit
   `menuBar({ model })` fallback rendered in-window when it returns
   `"inwindow"` (Linux/Android, or `DD_MENU=inwindow`).
5. **Tray** — tray-resident apps use `downdraft.tray?.create(...)` paired
   with `closePolicy: "explicit"`.
6. **Second instance** — single-instance apps handle forwarded launches
   with `downdraft.onSecondInstance` (requires the `singleInstance` opt-in
   in both the boot options and `downdraft.config.json`).
7. **`damageOnly` render** — UI-driven apps render with
   `damageOnly: true` (and `setViewportCount(0)` when panels are the whole
   picture) so idle CPU stays near zero.
8. **`DD_DIALOGS_MOCK` in tests** — e2e specs exercise dialogs through the
   mock path instead of real pickers.

## Testing the port

`draft test --app=<name>` runs `tests/e2e/<name>-smoke.spec.ts` through the
standard MCP harness (`launchApp`). The desktop-demo spec is the canonical
example: menu backend, close veto, second-instance forwarding, idle pump
counters, theme, settings, and `DD_DIALOGS_MOCK` dialogs — see
`tests/e2e/desktop-demo-smoke.spec.ts` in the engine repo.
