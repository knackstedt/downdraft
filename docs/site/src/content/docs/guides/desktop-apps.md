---
title: Desktop Applications
description: Building desktop apps on DownDraft — windows, menus, tray, dialogs, settings, damage-driven rendering
---

DownDraft doubles as a desktop-app platform: the same native runtime
(winit + wgpu) that renders game surfaces hosts full desktop applications
with OS menus, tray icons, native dialogs, and per-app settings. This guide
walks through building one task by task. `dev/apps/desktop-demo` in the
engine repo is the reference fixture exercising every feature here.

## Scaffold and boot

```bash
bunx @downdraft/cli new my-app --template app
```

A desktop app is an `AppModule` **without a sim worker** — everything lives
on the main thread (see [App Modules](/guides/app-modules/) for the boot
model). Boot it with the desktop-oriented options:

```ts
// src/native-entry.ts
import { runNativeAppModule } from "@downdraft/platform-native";
import { appModule } from "./app-module";

await runNativeAppModule(appModule, {
  title: "My App",
  appId: "downdraft-my-app",            // storage identity — keep stable forever
  desktopAppId: "com.example.myapp",    // optional; matches the packaged .desktop id
  singleInstance: true,
  closePolicy: "lastWindow",
  onCloseRequest: () => confirmClose(),
});
```

Mirror the identity in `downdraft.config.json` so the dev shell's early
window boot matches, and use the same reverse-DNS id as `build.appId` when
packaging — see [Packaging](/guides/packaging/) for why the alignment
matters (Wayland `app_id` ↔ `.desktop` file ↔ icon grouping):

```jsonc
{
  "native": {
    "appId": "downdraft-my-app",
    "desktopAppId": "com.example.myapp",
    "title": "My App",
    "singleInstance": true
  },
  "gpu": { "mode": "stability" }
}
```

`"gpu": { "mode": "stability" }` opts into the graceful adapter chain
(vulkan → gl → software) — the right default for a UI app, which must start
everywhere. The storage `appId` and the packaging `desktopAppId` are
deliberately separate knobs: the first roots user data (never change it),
the second is the Linux desktop-entry identity (follows packaging
conventions); `desktopAppId` only needs to be set when they differ.

## Damage-driven rendering

The single most important renderer switch for a desktop app:

```ts
export const appModule: AppModule = {
  renderer: (surface) => {
    const r = new AppRenderer(surface, {
      mode: "2d",
      damageOnly: true,
      clearColor: { r: 0.12, g: 0.12, b: 0.14, a: 1 },
    });
    r.setViewportCount(0);
    return r;
  },
  // ...
};
```

`damageOnly` skips the whole GPU block (acquire → encode → submit →
present) on ticks where nothing reported damage, and disarms the rAF chain
down to a low-rate keepalive (`damageIdleFps`, default 20 Hz — `0` sleeps
fully, waking only on damage). Damage sources — html-ui repaints,
pointer/wheel/key input, resize, explicit `renderer.requestFrame()` calls —
re-arm the chain immediately. Without it the renderer composites the same
frame at display refresh forever; with it an idle app sits near zero CPU.
`setViewportCount(0)` drops the scene viewports — the html-ui panels are
the whole picture.

## The UI shell

Desktop UIs are html-ui documents — typically one `fit` panel covering the
surface, authored with the kit widgets. See [HTML UI](/guides/html-ui/)
for panels, mutator ops, and input:

```ts
import { createHtmlUi } from "@downdraft/engine/modules/html-ui";
import { bindKit, kitStyleTag } from "@downdraft/engine/libraries/html-ui-kit";

onReady(ctx) {
  ctx.renderer.useRendererModule?.(createHtmlUi({
    build(ui) {
      const panel = ui.mount(markup, {
        id: "app",
        rect: { x: 0, y: 0, w: 1, h: 1 },
        fit: true,                     // always covers the surface
      });
      bindKit(panel, { onAction: handleAction });
    },
  }));
}
```

## Windows

`AppWindow` (`@downdraft/platform-native`) is the uniform window handle:
`AppWindow.primary()`, `AppWindow.list()`, `AppWindow.create({...})` for
secondary windows. Runtime controls work on any handle: `setTitle`,
`setSize`, `minimize`/`maximize`/`restore`, `setVisible`, `focus`,
`setFullscreen`, `setDecorations`, `setAlwaysOnTop`, `setResizable`,
`setMinSize`/`setMaxSize`, `requestAttention`, `getTheme`, and
`native.requestClose()` for a close that honors the veto path.

Primary-window creation is configured through the `runNativeAppModule`
options (`title`, `width`, `height`, `iconPath`, `focused`); anything else
— `setResizable`, `setDecorations`, `setMinSize`/`setMaxSize`,
`setAlwaysOnTop`, `setPos` — is applied at runtime through the `AppWindow`
handle once the host is up. Window position/size/maximized state persist to
`<configDir>/window-state.json` and restore on next launch.

## Close lifecycle and the veto

- `closePolicy: "lastWindow"` (default) — an accepted close quits the
  process. `"explicit"` — closing only *hides* the window; the process
  stays alive until `downdraft.quit()` — the tray-app shape.
- `onCloseRequest(win)` — sync or async veto hook; return `false` to keep
  the window mapped (unsaved-changes prompts). It arms the native close
  intercept: the window emits a cancelable `"closerequest"` event and any
  listener's `preventDefault()` wins over the policy default. The veto can
  settle asynchronously — the window stays mapped while the callback is
  pending, then follows the policy (close under `lastWindow`, hide under
  `explicit`).

## Document-style multi-window apps

The primary window is process-special: the host boot blocks on it and its
unvetoed close is the normal application-exit path. Document-centric apps
(one OS window per document) therefore use the primary as a hidden
lifecycle anchor and open every user-visible document as a secondary window
through `DocumentWindowManager`:

```ts
// src/native-entry.ts
await runNativeAppModule(appModule, {
  title: "Editor",
  appId: "downdraft-editor",
  desktopAppId: "com.example.editor",
  hidden: true,
  skipTaskbar: true,
  focusOnSecondInstance: false,
});
```

Mirror `hidden` and `skipTaskbar` in `downdraft.config.json`'s `native`
block so the dev shell's early window boot does not flash the anchor:

```json
{
  "native": {
    "appId": "downdraft-editor",
    "desktopAppId": "com.example.editor",
    "hidden": true,
    "skipTaskbar": true
  }
}
```

Then own the document set explicitly:

```ts
import { DocumentWindowManager } from "@downdraft/platform-native";

const documents = new DocumentWindowManager(); // quit on last document by default

function openDocument(title: string) {
  const win = documents.open({
    title,
    width: 900,
    height: 700,
    onCloseRequest: async () => confirmDiscardIfDirty(),
  });
  // Rendering is intentionally app-owned: attach your document renderer/UI
  // to win.surface. Each window has an independent NativeSurface.
  return win;
}

downdraft.onSecondInstance(() => {
  documents.focusLatest();
});
```

The manager composes per-document close vetoes, tracks direct and requested
closes, emits `onWindowClosed`/`onLastWindowClosed`, and requests the normal
process quit when the final document closes. Set `quitOnLastWindow: false`
for tray-resident apps or macOS-style apps that remain alive with no open
documents. It is a lifecycle primitive, not a document model or multi-window
renderer: dirty-state tracking, per-window rendering, and file ownership
remain app responsibilities.

## Deep links, file associations, and launch inputs

Linux/Windows deep links and association-opened files arrive as argv. The
host parses them into a stable `AppLaunchContext` — custom schemes become
`{ type:"url" }`, `file://` URLs and path-like positional arguments become
`{ type:"file" }` resolved against the launching cwd, and flags are ignored:

```ts
const initial = downdraft.getLaunchContext?.();
for (const input of initial?.inputs ?? []) openInput(input);

downdraft.onLaunchInputs?.(({ inputs, secondInstance }) => {
  // Usually a single-instance handoff after startup.
  for (const input of inputs) openInput(input);
});
```

Packaged Linux apps should normally declare integration in `package.json`'s
electron-builder-style `build` block; `draft release` writes the desktop
entry `MimeType=` list and private shared-mime-info XML into deb/AppImage/
Flatpak/RPM payloads:

```json
{
  "build": {
    "protocols": [{ "schemes": ["myapp"] }],
    "fileAssociations": [{
      "ext": "ddscene",
      "name": "Scene",
      "mimeType": "application/x-ddscene"
    }]
  }
}
```

Windows single-binary packaging has no installer hook, so the packager emits
`<exe>.integrations.reg` beside the executable; installers or first-run setup
can import its per-user HKCU scheme/ProgID entries. Runtime registration is
also available for dynamic schemes or installer-less builds:

```ts
await downdraft.registerUrlScheme?.({ scheme: "myapp", displayName: "My App" });
await downdraft.registerFileType?.({ extension: "ddscene", displayName: "Scene" });
```

Runtime registration is best-effort and per-user on Windows/Linux. macOS URL
schemes and document types remain packaging-time Info.plist declarations and
are intentionally unsupported until the macOS `.app` bundle path exists.

## Badge, progress, and global hotkeys

`downdraft.setBadgeCount(count|null)` uses the macOS dock badge and the
best-effort Unity launcher DBus API on supporting Linux desktops. Windows has
no simple numeric badge equivalent and returns `false`.
`downdraft.setTaskbarProgress(0..1|null, state)` uses `ITaskbarList3` on
Windows and the same best-effort Linux launcher API; macOS returns `false`.
Both APIs report whether the platform accepted the request — always clear
progress/badge state yourself rather than assuming a WM did it.

Global shortcuts use Electron-style accelerators:

```ts
const unregister = downdraft.registerGlobalHotkey?.("CmdOrCtrl+Shift+Space", () => {
  togglePalette();
}, { description: "Toggle command palette" });
```

Linux/X11 uses `XGrabKey`; Wayland uses the XDG GlobalShortcuts portal;
Windows and macOS use native hotkey registration. Wayland consent/binding is
asynchronous and compositor-controlled: a non-null registration means the
shortcut set was accepted by the portal actor, not that the exact chord has
already been granted. Treat activation as best-effort and provide an in-app
fallback command. `downdraft.globalHotkeySupported?.()` reports native FFI
availability, not portal permission.

## Menus

`downdraft.setMenu(model)` installs a real OS menu on Windows (HMENU) and
macOS (NSMenu). On Linux it returns `"inwindow"` — render the kit
`menuBar` inside your html-ui document instead. Picks arrive through the
same callback either way:

```ts
import { menuBar } from "@downdraft/engine/libraries/html-ui-kit";

const backend = downdraft.setMenu?.(MENU);   // "native" | "inwindow" | "unavailable"
// when backend === "inwindow": include menuBar({ model: MENU }) in the doc markup
downdraft.onMenuAction((id) => { /* id from the model */ });
downdraft.setMenuItemChecked("view.dark", dark);
downdraft.setMenuItemEnabled("file.save", dirty);
```

The model (`AppMenuModel` from `@downdraft/engine/app/shared/types`)
supports `item`, `check`, `separator`, `predefined` (OS-supplied items:
copy/paste/quit/about/services…), and nested `submenu`s, with muda-syntax
accelerators (`"CmdOrCtrl+O"`). `DD_MENU=inwindow` forces the kit fallback
for testing. `downdraft.showContextMenu(x, y, model)` opens a native popup
where supported.

## Tray

`downdraft.tray` is a namespaced API over the `dd_tray_*` FFI group:

```ts
const ok = downdraft.tray?.create({
  icon: "/abs/path/icon.png",
  tooltip: "My App",
  menu: { items: [{ id: "quit", label: "Quit" }] },
  menuOnLeftClick: false,
});
downdraft.tray?.onEvent((e) => { /* click/doubleClick/enter/move/leave */ });
downdraft.tray?.onAction((id) => { /* tray menu item id, prefix stripped */ });
downdraft.tray?.destroy();
```

On Linux the tray uses the `ksni` backend — pure-DBus StatusNotifierItem,
working on KDE/GNOME/XFCE without libappindicator. Where no SNI watcher
exists, `create` returns `false`. Tray menu picks also appear on
`downdraft.onMenuAction` prefixed `tray:`. Pair the tray with
`closePolicy: "explicit"` for background-resident apps.

## Single instance

Single-instance mode is opt-in: pass `singleInstance: true` to
`runNativeAppModule` **and** set `native.singleInstance: true` in
`downdraft.config.json` (the config copy lets the dev shell lock before its
early window boots). The primary creates `<configDir>/singleton.lock`; a
second launch forwards `{ argv, cwd }` over the instance socket and exits.
The default reaction raises, unhides, and focuses the primary window
(`focusOnSecondInstance: false` opts out); handle the payload yourself:

```ts
downdraft.onSecondInstance(({ argv, cwd }) => {
  openFile(argv.at(-1));
});
```

`DOWNDRAFT_MULTI_INSTANCE=1` and deterministic test mode bypass the lock.
Without the opt-in, every launch is independent even when it uses the same
appId.

## Dialogs, notifications, theme

- `downdraft.showOpenDialog` / `showSaveDialog` / `pickFolder` — detached
  `rfd` pickers; resolve `null` on cancel.
- `downdraft.showMessageBox({ title, message, level, buttons })` → pressed
  index.
- `downdraft.notify({ title, body, icon })` — OS notification.
- `downdraft.getTheme()` / `onThemeChanged(cb)` — system light/dark.
- `DD_DIALOGS_MOCK=1` resolves every picker synchronously with
  `DD_DIALOGS_MOCK_PATH` — the test-mode path the e2e specs use.

## Paths and settings

`downdraft.paths` = `{ configDir, dataDir, cacheDir }` resolved per
platform convention (XDG on Linux, `%APPDATA%`/`%LOCALAPPDATA%` on Windows,
`~/Library` on macOS), all rooted at the `appId`.

`downdraft.settings` is a typed KV store over `<configDir>/settings.json`:

```ts
downdraft.settings.get("theme", "light");   // read with fallback
downdraft.settings.set("theme", "dark");    // JSON values only; set(key, undefined) removes
downdraft.settings.getAll();
const off = downdraft.settings.watch("theme", cb);
downdraft.settings.flush();                  // force the debounced write (e.g. before quit)
```

Writes are debounced (~200 ms) and atomic (tmp + rename); the file carries
a `schemaVersion` for future migrations. `watch` fires on same-process
`set` calls only.

## Authoring checklist

1. `downdraft.config.json`: unique `native.appId`, `native.title`,
   `native.desktopAppId` when the packaged desktop-file id differs from the
   storage id, `native.singleInstance` for single-instance apps, and
   `"gpu": { "mode": "stability" }`.
2. Renderer: `mode: "2d"`, `setViewportCount(0)`, `damageOnly: true`,
   explicit `clearColor`.
3. One `fit: true` html-ui doc; kit `menuBar({ model })` when `setMenu`
   returns `"inwindow"`.
4. `closePolicy`/`onCloseRequest` matching the app's close semantics.
5. Optional: tray icon, settings persistence, second-instance handling,
   `DD_DIALOGS_MOCK`-aware tests.
