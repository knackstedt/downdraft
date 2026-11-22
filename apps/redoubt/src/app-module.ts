// ============================================================================
// app-module.ts — Redoubt app host.
//
// The window is a thin client for `redoubtd`: all state lives in the daemon
// and arrives over the unix-socket JSON-RPC link (daemon-client.ts). The
// shell is one fit:true Blitz doc with a sidebar + page region; pages
// re-render on store.notify() (subscription → setInnerHtml). closePolicy
// "explicit" hides the window on close — quitting is File→Quit / tray Quit.
// ============================================================================

import { AppRenderer } from "@downdraft/engine";
import { createAppMcp, downdraft, jsonResult, type AppContext, type AppModule } from "@downdraft/engine/app/main";
import type { AppMenuBackend, AppMenuModel } from "@downdraft/engine/app/shared/types";
import { bindKit, kitStyleTag, menuBar, type Toast } from "@downdraft/engine/libraries/html-ui-kit";
import { createHtmlUi } from "@downdraft/engine/modules/html-ui";
import { AppWindow } from "@downdraft/platform-native";
import { readFileSync } from "node:fs";
import { DaemonClient, ensureDaemon } from "./daemon-client";
import { APP_CSS, lastDropdown, shellHtml } from "./pages";
import { PAGES, remoteTypeOptions, store, type PageId, type SunNode } from "./store";
import type { JobInfo, Plan, Repository, SyncJob, Target } from "./protocol";

// ── menu model ──

const MENU: AppMenuModel = {
  items: [
    {
      type: "submenu", label: "File", items: [
        { id: "file.backupnow", label: "Back Up Now", accelerator: "CmdOrCtrl+B" },
        { type: "separator" },
        { id: "file.close", label: "Hide Window", accelerator: "CmdOrCtrl+W" },
        { id: "file.quit", label: "Quit Redoubt", accelerator: "CmdOrCtrl+Q" },
      ],
    },
    {
      type: "submenu", label: "View", items: [
        { id: "view.overview", label: "Overview", accelerator: "CmdOrCtrl+1" },
        { id: "view.plans", label: "Backup Jobs", accelerator: "CmdOrCtrl+2" },
        { id: "view.targets", label: "Targets", accelerator: "CmdOrCtrl+3" },
        { id: "view.snapshots", label: "Snapshots", accelerator: "CmdOrCtrl+4" },
        { id: "view.sync", label: "Sync", accelerator: "CmdOrCtrl+5" },
        { id: "view.settings", label: "Settings", accelerator: "CmdOrCtrl+6" },
        { type: "separator" },
        { id: "view.repaint", label: "Repaint", accelerator: "F5" },
      ],
    },
    {
      type: "submenu", label: "Tools", items: [
        { id: "tools.tray", label: "Toggle Tray Icon" },
        { id: "tools.daemon", label: "Daemon Status" },
        { type: "separator" },
        { id: "tools.notify", label: "Test Notification" },
      ],
    },
  ],
};

let appWindow: AppWindow | undefined;
let menuBackend: AppMenuBackend = "unavailable";
let inWindowBar = false;
const client = new DaemonClient();

function toast(text: string, kind: Toast["kind"] = "info"): void {
  const id = `t${Date.now()}-${store.toasts.length}`;
  store.toasts.push({ id, message: text, kind });
  refresh?.();
  // Toasts accumulate forever without expiry — a stack of old ones covers
  // the top-right of the window and never goes away.
  setTimeout(() => {
    const i = store.toasts.findIndex((t) => t.id === id);
    if (i >= 0) {
      store.toasts.splice(i, 1);
      refresh?.();
    }
  }, 6000);
}

function navTo(page: PageId): void {
  store.page = page;
  store.pop = null;
  store.modal = null;
  downdraft.settings?.set("ui.page", page);
  refresh?.();
  // Nav pages showed whatever was cached since the last daemon event — a
  // scheduled job or out-of-band change stayed invisible. Refetch on nav.
  void refreshAll();
}

function handleMenu(id: string): void {
  if (id === "view.repaint") { refresh?.(); return; }
  if (id.startsWith("view.")) {
    const page = id.slice(5) as PageId;
    if (PAGES.some((p) => p.id === page)) navTo(page);
    return;
  }
  switch (id) {
    case "file.close": appWindow?.native.requestClose(); break;
    case "file.quit": void downdraft.quit(); break;
    case "file.backupnow": void runBackupNow(); break;
    case "tools.tray": toggleTray(); break;
    case "tools.daemon": void refreshAll().then(() => toast(store.daemonConnected ? "daemon connected" : "daemon offline", store.daemonConnected ? "good" : "bad")); break;
    case "tools.notify": void downdraft.notify?.({ title: "Redoubt", body: "Notifications work." }); break;
    default: break;
  }
}

let trayCreated = false;
function toggleTray(): boolean {
  const api = downdraft.tray;
  if (!api) { toast("no tray backend (no SNI watcher?)", "warn"); return false; }
  if (trayCreated) { trayCreated = !api.destroy(); refresh?.(); return true; }
  trayCreated = api.create({
    tooltip: "Redoubt",
    menu: {
      items: [
        { id: "show", label: "Show Redoubt" },
        { id: "backupnow", label: "Back Up Now" },
        { type: "separator" },
        { id: "quit", label: "Quit" },
      ],
    },
  });
  refresh?.();
  return trayCreated;
}

async function runBackupNow(): Promise<void> {
  if (!client.connected) { toast("daemon offline", "bad"); return; }
  const plan = store.plans.find((p) => p.enabled);
  if (!plan) { toast("no enabled plan", "warn"); return; }
  try { await client.rpc("plan.runNow", { id: plan.id }); }
  catch (e) { toast(`run failed: ${e}`, "bad"); }
}

// ── daemon refresh ──

async function refreshAll(): Promise<void> {
  if (!client.connected) {
    if (store.daemonConnected) { store.daemonConnected = false; store.notify(); }
    return;
  }
  try {
    const [status, plans, repositories, targets, syncs, jobs] = await Promise.all([
      client.status(),
      client.rpc<Plan[]>("plan.list"),
      client.rpc<Repository[]>("repo.list"),
      client.rpc<Target[]>("target.list"),
      client.rpc<SyncJob[]>("sync.list"),
      client.rpc<JobInfo[]>("job.list"),
    ]);
    store.status = status;
    store.plans = plans;
    store.repositories = repositories;
    store.targets = targets;
    store.syncs = syncs;
    store.jobs = jobs;
    store.daemonConnected = true;
    store.lastError = null;
  } catch (e) {
    store.daemonConnected = false;
    store.lastError = String(e);
  }
  store.notify();
}

let refresh: (() => void) | undefined;
/** Doc action dispatcher — set inside build() so MCP automation can drive
 *  the same verb path real clicks take. */
let uiAction: ((verb: string, data: Record<string, string>) => void) | undefined;
/** Doc key injector — same path OS key events take (host.sendKey). */
let uiKey: ((down: boolean, key: string, opts?: { code?: string; text?: string; mods?: string[] }) => void) | undefined;

export const appModule: AppModule = {
  // 2D, zero viewports, damage-driven — the window idles at ~0 GPU while the
  // daemon does the real work.
  renderer: (canvas) => {
    const r = new AppRenderer(canvas, {
      mode: "2d",
      damageOnly: true,
      clearColor: { r: 0.09, g: 0.09, b: 0.11, a: 1 },
    });
    r.setViewportCount(0);
    return r;
  },

  onReady(ctx: AppContext) {
    appWindow = AppWindow.primary();

    menuBackend = downdraft.setMenu?.(MENU) ?? "unavailable";
    inWindowBar = menuBackend === "inwindow";
    downdraft.onMenuAction?.((id) => handleMenu(id));
    downdraft.tray?.onAction((id) => {
      if (id === "show") appWindow?.setVisible(true);
      else if (id === "backupnow") void runBackupNow();
      else if (id === "quit") void downdraft.quit();
    });

    const saved = downdraft.settings?.get<string>("ui.page", "overview");
    if (PAGES.some((p) => p.id === saved)) store.page = saved as PageId;

    let respawnAt = 0;
    client.onConnection((connected) => {
      const changed = store.daemonConnected !== connected;
      store.daemonConnected = connected;
      if (connected) { respawnAt = 0; void refreshAll(); return; }
      // A dropped socket with nothing listening reconnect-loops forever —
      // each close event used to notify() and rebuild the DOM, destroying
      // input focus every ~1.5s. Only re-render on the transition, and
      // re-run the autospawn probe (throttled) so a crashed daemon revives.
      if (changed) store.notify();
      const now = Date.now();
      if (now > respawnAt) {
        respawnAt = now + 30_000;
        void ensureDaemon(client);
      }
    });
    client.onEvent((method, params) => {
      if (method.startsWith("job.")) void refreshAll();
      if (method === "job.done") {
        const j = (params as { job?: { state?: string; kind?: string } } | undefined)?.job;
        if (j?.kind === "backup") toast(j.state === "done" ? "backup finished" : `backup ${j.state}`, j.state === "done" ? "good" : "bad");
      }
      if (method === "remote.progress") {
        store.remoteProgress = String((params as { message?: string })?.message ?? "");
        refresh?.();
      }
      if (method === "storage.warning") {
        store.storageWarn = String((params as { reason?: string })?.reason ?? "storage running low");
        toast(`storage warning: ${store.storageWarn}`, "warn");
      }
      if (method === "password.due") {
        const id = String((params as { repositoryId?: string })?.repositoryId ?? "");
        if (id && !store.passwordDue.includes(id)) store.passwordDue.push(id);
        toast("repository password check due", "warn");
      }
    });

    ctx.renderer.useRendererModule?.(
      createHtmlUi({
        build(ui) {
          // Fonts as ui:// resources before mount so first layout uses them.
          let fontCss = "";
          const FONT_FILES: [string, string][] = [
            ["UbuntuSans", "/usr/share/fonts/truetype/ubuntu/Ubuntu-R.ttf"],
            ["UbuntuSans-medium", "/usr/share/fonts/truetype/ubuntu/Ubuntu-M.ttf"],
            ["UbuntuSans-bold", "/usr/share/fonts/truetype/ubuntu/Ubuntu-B.ttf"],
            ["UbuntuMono", "/usr/share/fonts/truetype/ubuntu/UbuntuMono-R.ttf"],
            ["UbuntuMono-bold", "/usr/share/fonts/truetype/ubuntu/UbuntuMono-B.ttf"],
          ];
          FONT_FILES.forEach(([family, path]) => {
            const url = `ui://font/${family}`;
            try {
              const bytes = readFileSync(path);
              void ui.loadResource(url, bytes);
              const weight = family.endsWith("-bold") ? "700" : family.endsWith("-medium") ? "500" : "400";
              fontCss += `@font-face { font-family:'${family.replace(/-(medium|bold)$/, "")}'; src:url('${url}'); font-weight:${weight}; }\n`;
              fontCss += `@font-face { font-family:'${family}'; src:url('${url}'); }\n`;
            } catch { /* font absent on this distro */ }
          });
          const doc = ui.mount(
            `<html><head>${kitStyleTag()}<style>${fontCss}${APP_CSS}</style></head><body>
              ${inWindowBar ? menuBar({ model: MENU }) : ""}
              <div id="rd-root">${shellHtml()}</div>
            </body></html>`,
            { id: "app", rect: { x: 0, y: 0, w: 1, h: 1 }, fit: true },
          );

          // DOM focus dies with every setInnerHtml. Track the focused
          // editable's id (focus/blur events pass through bindKit's
          // onEvent) and restore it after the swap — daemon events and
          // the reconnect loop re-render often enough to eat keystrokes.
          let focusedId: string | null = null;
          refresh = () => {
            const sel = focusedId ? `[id="${focusedId}"]` : null;
            doc.setInnerHtml("#rd-root", shellHtml());
            if (sel) doc.focus(sel);
          };
          store.subscribe(refresh);

          const docAction = (verb: string, data: Record<string, string>): void => {
            if (verb === "menuitem") { handleMenu(data.mid ?? ""); return; }
            if (verb === "dismiss") {
              const i = store.toasts.findIndex((t) => t.id === data.id);
              if (i >= 0) { store.toasts.splice(i, 1); refresh?.(); }
              return;
            }
            if (verb === "pop:open") { void openPopover(String(data.id ?? "")); return; }
            if (verb === "pop:close") { store.pop = null; refresh?.(); return; }
            if (verb === "pop:pick") {
              const id = String(data.id ?? "");
              store.pop = null;
              applyDropdownChoice(id, String(data.value ?? ""), Number(data.i ?? -1));
              refresh?.();
              return;
            }
            void handleVerb(verb, data);
          };
          uiAction = docAction;
          uiKey = (down, key, opts) => doc.sendKey(down, key, opts);
          bindKit(doc, {
            onAction(verb, data) { docAction(verb, data); },
            onEvent(ev) {
              if (ev.t === "focus") focusedId = ev.g === "input" || ev.g === "textarea" ? ev.id ?? null : null;
              else if (ev.t === "blur") focusedId = null;
            },
            onChange(id, kind, value) {
              if ((kind === "input" || kind === "number") && store.pwFields.has(id)) {
                // Masked password field — the editor contains "•"s plus
                // whatever the user just typed/erased. Diff the shown text
                // against the previous mask to recover the real value, then
                // push the mask (or the real text, when revealed) back.
                const prev = store.pwReal[id] ?? "";
                const mask = "•".repeat(prev.length);
                const shown = String(value);
                if (shown !== mask && !store.pwShown[id]) {
                  let p = 0;
                  while (p < shown.length && p < mask.length && shown[p] === "•") p++;
                  let s = 0;
                  while (s < shown.length - p && s < mask.length - p && shown[shown.length - 1 - s] === "•") s++;
                  const real = prev.slice(0, p) + shown.slice(p, shown.length - s) + prev.slice(prev.length - s);
                  store.pwReal[id] = real; store.form[id] = real;
                } else {
                  store.pwReal[id] = shown; store.form[id] = shown;
                }
                // setAttr("value") updates the editor buffer but doesn't
                // damage the node for repaint (stale paint showed the real
                // password). A full rebuild paints the mask reliably; focus
                // is restored via focusedId.
                refresh?.();
                return;
              }
              if (kind === "input" || kind === "number") store.form[id] = String(value);
              else if (kind === "choice") applyDropdownChoice(id, String(value));
              else if (kind === "select") {
                if (id === "plans-table") store.selectedPlanIdx = Number(value);
                if (id === "snap-table") store.selectedSnapIdx = Number(value);
                if (id === "browse-table") store.selectedBrowseIdx = Number(value);
                if (id === "sync-table") store.selectedSyncIdx = Number(value);
                if (id === "targets-table") store.selectedTargetIdx = Number(value);
                if (id === "viz-snap") store.form["viz-snap-i"] = String(snapListIndexForLabel(String(value)));
              }
            },
          });

          ui.onAction("nav", (d) => navTo(d.page as PageId));

          async function loadSnapshots(): Promise<void> {
            if (!store.snapshotsPlanId) return;
            store.snapshotsLoading = true; refresh?.();
            try {
              store.snapshots = await client.rpc("snapshot.list", { planId: store.snapshotsPlanId }) as typeof store.snapshots;
            } catch (e) { store.snapshots = []; toast(`snapshot list: ${e}`, "warn"); }
            store.snapshotsLoading = false; store.notify();
          }

          // Dropdown picks funnel here — popover items carry data-i/data-value;
          // the -i index fields keep the submit handlers index-based.
          function applyDropdownChoice(id: string, value: string, i = -1): void {
            if (id === "plan-repo") store.form["plan-repo-i"] = String(store.repositories.findIndex((r) => r.name === value));
            if (id === "plan-sched") store.form["plan-sched-i"] = String(["manual", "hourly", "daily", "every N minutes"].indexOf(String(value)));
            if (id === "snap-plan") {
              const p = store.plans.find((x) => x.name === value);
              if (p) { store.snapshotsPlanId = p.id; void loadSnapshots(); }
            }
            if (id === "remote-type") {
              store.form["remote-type-i"] = String(remoteTypeOptions().findIndex((t) => t.label === value));
              store.authState = null;
              refresh?.();
            }
            if (id === "repo-prov") { store.form["repo-prov"] = String(value); refresh?.(); }
            if (id === "repo-remote" || id === "sync-remote") {
              // i is the option index — the "+ New remote…" sentinel sits at
              // remotes.length, which the modal renders as the inline form.
              const remotes = store.targets.filter((t) => t.kind === "rclone");
              const idx = i >= 0 ? i : remotes.findIndex((t) => t.name === value);
              store.form[`${id}-i`] = String(idx);
              refresh?.();
            }
            if (id === "sync-dir") { store.form["sync-dir"] = String(value).startsWith("two") ? "twoway" : "oneway"; refresh?.(); }
            if (id === "sync-to") store.form["sync-to-i"] = String(value).startsWith("remote") ? "1" : "0";
            if (id === "rec-repo") store.form["rec-repo-i"] = String(i >= 0 ? i : 0);
            if (id === "viz-snap") store.form["viz-snap-i"] = String(i >= 0 ? i : 0);
          }

          // Hoist the open menu to the doc-end popover layer — the only way
          // it stacks over the fields that follow it in DOM order.
          async function openPopover(id: string): Promise<void> {
            if (store.pop?.id === id) { store.pop = null; refresh?.(); return; }
            const dd = lastDropdown(id);
            if (!dd || dd.disabled || !dd.options.length) return;
            const [btn, root] = await Promise.all([doc.getRect(`#${id} .dd-ddbtn`), doc.getRect("#rd-root")]);
            if (!btn) return;
            const menuH = dd.options.length * 30 + 10;
            const docH = root?.h ?? 720;
            const ox = root?.x ?? 0, oy = root?.y ?? 0;
            const down = btn.y - oy + btn.h + menuH + 8 <= docH;
            store.pop = {
              id, items: dd.options, selected: dd.selected,
              x: btn.x - ox, w: btn.w,
              y: down ? btn.y - oy + btn.h + 4 : Math.max(4, btn.y - oy - menuH - 4),
            };
            refresh?.();
          }

          function openModal(kind: typeof store.modal, payload: Record<string, string> = {}): void {
            store.modal = kind; store.modalPayload = payload; store.form = {}; store.formError = null; store.pop = null;
            store.pwFields = new Set(); store.pwReal = {}; store.pwShown = {};
            store.remoteProgress = ""; store.need2fa = false; store.busyLabel = "";
            store.editingPlanId = null; store.planScan = null; store.planExcludes = [];
            refresh?.();
          }
          function closeModal(): void { store.modal = null; store.busy = false; store.pop = null; store.formError = null; refresh?.(); }
          function formErr(msg: string): void { store.formError = msg; refresh?.(); }

          function snapListIndexForLabel(_label: string): number {
            return -1;
          }

          async function browseTo(objectId: string, name: string | null): Promise<void> {
            store.busy = true; refresh?.();
            try {
              const items = await client.rpc<typeof store.browseItems>("browse.ls", { repositoryId: store.browseRepoId, objectId });
              store.browseItems = items;
              if (name !== null) store.browseStack.push({ objectId, name });
            } catch (e) { formErr(String(e)); }
            store.busy = false; refresh?.();
          }

          async function vizSnapshot(idx: number): Promise<void> {
            const s = store.snapshots[idx];
            if (!s) return;
            const plan = store.plans.find((p) => p.id === store.snapshotsPlanId);
            if (!plan) return;
            try {
              const built = await client.rpc<{ built: boolean }>("catalog.built", { snapshotId: s.id });
              if (!built.built) {
                const r = await client.rpc<{ jobId: string }>("catalog.build", { repositoryId: plan.repositoryId, snapshotId: s.id });
                toast(`indexing snapshot… (job ${r.jobId})`, "info");
              }
              const t = await client.rpc<{ children: SunNode[] }>("catalog.tree", { snapshotId: s.id });
              store.snapTree = t.children;
              store.snapTreeLabel = s.id.slice(0, 8);
              store.notify();
            } catch (e) { toast(`catalog: ${e}`, "warn"); }
          }

          async function pickInto(field: string): Promise<void> {
            const p = await downdraft.pickFolder?.({});
            if (p?.[0]) { store.form[field] = p[0]; refresh?.(); }
          }

          /** Creates the remote described by the inline remote fields
           *  (remote-name / remote-type-i / rp-*). forRclone restricts the
           *  type list to real rclone types (repo/sync remote pickers).
           *  Returns the remote name, or null after showing a form error. */
          async function submitRemoteFields(f: Record<string, string>, forRclone = false): Promise<string | null> {
            if (!f["remote-name"]) { formErr("remote name required"); return null; }
            const sel = remoteTypeOptions(!forRclone)[Number(f["remote-type-i"] ?? 0)];
            if (!sel) { formErr("pick a remote type"); return null; }
            if (sel.type === "local") {
              if (!f["rp-path"]) { formErr("folder path required"); return null; }
              await client.rpc("target.addLocal", { name: f["remote-name"], path: f["rp-path"] });
            } else if (sel.oauth) {
              if (store.authState?.state !== "done" || !store.authState.token) {
                formErr("finish browser authorization first"); return null;
              }
              await client.rpc("target.authorizeFinish", { name: f["remote-name"], type: sel.type, token: store.authState.token });
            } else {
              const params: Record<string, string> = {};
              sel.params.forEach((p) => { const v = f[`rp-${p.key}`]; if (v) params[p.key] = v; });
              const r = await client.rpc<{ added?: string; need2fa?: boolean; error?: string }>(
                "target.addRemote", { name: f["remote-name"], type: sel.type, params });
              if (r?.need2fa) {
                // First sign-in demanded a 2FA code — reveal the prompt and
                // let the user retry with it. Their other fields stay put.
                store.need2fa = true;
                formErr("This account needs a 2FA code — enter it below and press OK.");
                return null;
              }
            }
            return f["remote-name"];
          }

          /** Resolves the remote chosen in a repo/sync picker — index into
           *  rclone targets, or the "+ New remote…" sentinel which creates
           *  one from the inline fields first. */
          async function resolveRemote(f: Record<string, string>, idxKey: string): Promise<string | null> {
            const remotes = store.targets.filter((t) => t.kind === "rclone");
            const rIdx = Number(f[idxKey] ?? 0);
            if (remotes.length === 0 || rIdx >= remotes.length) {
              const name = await submitRemoteFields(f, true);
              if (name) toast(`remote ${name} added`, "good");
              return name;
            }
            return remotes[rIdx]?.name ?? null;
          }

          async function submitModal(): Promise<void> {
            const f = store.form;
            try {
              if (store.modal === "confirm") {
                const verb = store.confirmVerb;
                closeModal();
                if (verb) await handleVerb(verb, {});
                return;
              }
              if (store.modal === "new-repo") {
                if (!f["repo-name"]) return formErr("name required");
                const rcloneProv = (f["repo-prov"] ?? "filesystem") === "rclone";
                if (!rcloneProv && !f["repo-path"]) return formErr("folder required");
                if (!f["repo-pw"]) return formErr("passphrase required");
                if (f["repo-pw"] !== f["repo-pw2"]) return formErr("passphrases don't match");
                let location: Record<string, unknown>;
                store.busy = true; refresh?.();
                if (rcloneProv) {
                  const remoteName = await resolveRemote(f, "repo-remote-i");
                  if (!remoteName) { store.busy = false; refresh?.(); return; }
                  location = { provider: "rclone", remote: remoteName, path: f["repo-rpath"] || "redoubt" };
                } else {
                  location = { provider: "filesystem", path: f["repo-path"] };
                }
                await client.rpc("repo.create", { name: f["repo-name"], passphrase: f["repo-pw"], location });
                toast("repository created", "good"); closeModal(); await refreshAll();
              } else if (store.modal === "new-remote") {
                store.busy = true; refresh?.();
                const name = await submitRemoteFields(f);
                if (!name) { store.busy = false; refresh?.(); return; }
                toast(`remote ${name} added`, "good"); closeModal(); await refreshAll();
              } else if (store.modal === "new-sync") {
                if (!f["sync-name"]) return formErr("name required");
                if (!f["sync-local"]) return formErr("local folder required");
                store.busy = true; refresh?.();
                const remoteName = await resolveRemote(f, "sync-remote-i");
                if (!remoteName) { store.busy = false; refresh?.(); return; }
                await client.rpc("sync.create", {
                  name: f["sync-name"], localPath: f["sync-local"],
                  remote: `${remoteName}:${f["sync-rpath"] || "sync"}`,
                  direction: f["sync-dir"] === "twoway" ? "twoway" : "oneway",
                  remoteIsSource: f["sync-to-i"] === "1",
                  schedule: null, enabled: true,
                });
                toast("sync created", "good"); closeModal(); await refreshAll();
              } else if (store.modal === "recovery") {
                if (store.form["recovery-key"]) { closeModal(); return; }
                const repo = store.repositories[Number(f["rec-repo-i"] ?? 0)];
                if (!repo) return formErr("pick a repository");
                store.busy = true; refresh?.();
                const r = await client.rpc<{ recoveryKey: string }>("keybox.addRecipient", {
                  repositoryId: repo.id, label: f["rec-label"] || "recovery",
                });
                store.busy = false;
                store.form["recovery-key"] = r.recoveryKey;
                refresh?.();
              } else if (store.modal === "new-plan") {
                if (!f["plan-name"]) return formErr("name required");
                if (!f["plan-src"]) return formErr("source folder required");
                const repo = store.repositories[Number(f["plan-repo-i"] ?? 0)];
                if (!repo) return formErr("create a repository first (Targets page)");
                const schedIdx = Number(f["plan-sched-i"] ?? 0);
                const schedRule = schedIdx === 1 ? { kind: "hourly" }
                  : schedIdx === 2 ? { kind: "daily", hour: 2, minute: 0 }
                  : schedIdx === 3 ? { kind: "interval", everyMinutes: Number(f["plan-sched-min"]) || 60 }
                  : null;
                const schedule = schedRule ? { rule: schedRule, onTargetAvailable: false, onAcOnly: false } : null;
                const editing = store.plans.find((p) => p.id === store.editingPlanId);
                store.busy = true; refresh?.();
                await client.rpc("plan.create", {
                  id: store.editingPlanId ?? "", name: f["plan-name"],
                  sources: [{ path: f["plan-src"], excludeProfileId: "default", extraExcludes: store.planExcludes }],
                  repositoryId: repo.id,
                  retention: { minCount: Number(f["plan-min"] ?? 3) || 3, maxAgeDays: Number(f["plan-maxage"]) || null },
                  enabled: editing?.enabled ?? true,
                  lastRunAt: editing?.lastRunAt ?? null, schedule,
                });
                toast(editing ? "job updated" : "backup job created", "good"); closeModal(); await refreshAll();
              } else if (store.modal === "restore") {
                const dir = f["restore-dir"];
                if (!dir) return formErr("choose a target folder");
                store.busy = true; refresh?.();
                const repo = store.repositories.find((r) => r.id === store.modalPayload.repositoryId);
                await client.rpc("snapshot.restore", { repositoryId: repo?.id, snapshotId: store.modalPayload.snapshotId, targetDir: dir });
                toast(`restore started → ${dir}`, "good"); closeModal();
              } else if (store.modal === "unlock-repo") {
                store.busy = true; refresh?.();
                if (store.modalPayload.verify === "1") {
                  const r = await client.rpc<{ ok: boolean }>("repo.passwordVerify", { id: store.modalPayload.id, passphrase: f["unlock-pw"] });
                  if (!r.ok) { store.busy = false; return formErr("wrong passphrase"); }
                  store.passwordDue = store.passwordDue.filter((x) => x !== store.modalPayload.id);
                  toast("passphrase confirmed", "good"); closeModal(); await refreshAll();
                } else {
                  await client.rpc("repo.unlock", { id: store.modalPayload.id, passphrase: f["unlock-pw"] });
                  toast("repository unlocked", "good"); closeModal(); await refreshAll();
                }
              }
            } catch (e) {
              store.busy = false;
              formErr(String(e));
            }
          }

          async function handleVerb(verb: string, _data: Record<string, string>): Promise<void> {
            switch (verb) {
              case "daemon:reconnect": void ensureDaemon(client).then(refreshAll); break;
              case "repo:new": {
                try {
                  store.targets = await client.rpc("target.list") as typeof store.targets;
                  if (!store.remoteTypes.length) store.remoteTypes = await client.rpc("target.types") as typeof store.remoteTypes;
                } catch { /* offline */ }
                openModal("new-repo"); break;
              }
              case "repo:recovery": openModal("recovery"); break;
              case "plan:new": openModal("new-plan"); break;
              case "plan:edit": {
                const p = store.plans[store.selectedPlanIdx ?? 0];
                if (!p) { toast("select a job first", "warn"); break; }
                openModal("new-plan");
                store.editingPlanId = p.id;
                const src = p.sources[0];
                store.form = {
                  "plan-name": p.name, "plan-src": src?.path ?? "",
                  "plan-repo-i": String(Math.max(0, store.repositories.findIndex((r) => r.id === p.repositoryId))),
                  "plan-sched-i": String(p.schedule?.rule.kind === "hourly" ? 1 : p.schedule?.rule.kind === "daily" ? 2 : p.schedule?.rule.kind === "interval" ? 3 : 0),
                  "plan-sched-min": String(p.schedule?.rule.kind === "interval" ? p.schedule.rule.everyMinutes : 60),
                  "plan-min": String(p.retention.minCount),
                  "plan-maxage": String(p.retention.maxAgeDays ?? 0),
                };
                store.planExcludes = [...(src?.extraExcludes ?? [])];
                refresh?.();
                break;
              }
              case "plan:delete": {
                const p = store.plans[store.selectedPlanIdx ?? 0];
                if (!p) { toast("select a job first", "warn"); break; }
                store.confirmVerb = "plan:delete:confirmed";
                openModal("confirm", {
                  title: `Delete “${p.name}”?`,
                  body: "Snapshots already taken are kept in the repository — only the schedule is removed.",
                });
                store.confirmVerb = "plan:delete:confirmed";
                break;
              }
              case "plan:delete:confirmed": {
                const p = store.plans[store.selectedPlanIdx ?? 0];
                if (!p) break;
                void client.rpc("plan.delete", { id: p.id }).then(() => {
                  toast(`deleted ${p.name}`, "info"); void refreshAll();
                }).catch((e) => toast(`delete: ${e}`, "bad"));
                break;
              }
              case "plan:run": {
                const p = store.plans[store.selectedPlanIdx ?? 0];
                if (!p) { toast("select a job first", "warn"); break; }
                if (store.jobs.some((j) => j.state === "running" && j.planId === p.id)) {
                  toast(`${p.name} is already running`, "info");
                  break;
                }
                // Optimistic job entry — the chip appears on this click
                // instead of waiting for the daemon's first job.progress
                // event. refreshAll() replaces it with the real record.
                store.jobs.unshift({
                  id: `optimistic-${p.id}`, kind: "backup", planId: p.id,
                  state: "running", progress: 0, message: "starting…", startedAt: Date.now(),
                });
                refresh?.();
                void client.rpc<{ jobId: string; alreadyRunning?: boolean }>("plan.runNow", { id: p.id })
                  .then((r) => {
                    if (r?.alreadyRunning) toast(`${p.name} is already running`, "info");
                    void refreshAll();
                  })
                  .catch((e) => {
                    store.jobs = store.jobs.filter((j) => j.id !== `optimistic-${p.id}`);
                    toast(`run: ${e}`, "bad");
                    refresh?.();
                  });
                break;
              }
              case "plan:scan": {
                const src = store.form["plan-src"];
                if (!src) { formErr("set a source folder first"); break; }
                void (async () => {
                  store.busy = true; store.busyLabel = `Scanning ${src}…`; refresh?.();
                  try {
                    const r = await client.rpc<{ total: number; roots: SunNode[] }>(
                      "disk.scan", { paths: [src] });
                    // A lone root is the source dir itself — its children are
                    // the exclusion candidates.
                    const kids = r.roots.length === 1 ? (r.roots[0].children ?? []) : r.roots;
                    store.planScan = { total: r.total, roots: kids.length ? kids : r.roots };
                    store.formError = null;
                  } catch (e) { formErr(`scan: ${e}`); }
                  store.busy = false; store.busyLabel = ""; refresh?.();
                })();
                break;
              }
              case "plan:extoggle": {
                const name = _data.path ?? "";
                const pat = `${name}/**`;
                if (store.planExcludes.includes(pat)) store.planExcludes = store.planExcludes.filter((x) => x !== pat);
                else store.planExcludes = [...store.planExcludes, pat];
                refresh?.();
                break;
              }
              case "plan:exadd": {
                const v = (store.form["plan-exadd"] ?? "").trim();
                if (v && !store.planExcludes.includes(v)) store.planExcludes = [...store.planExcludes, v];
                store.form["plan-exadd"] = "";
                refresh?.();
                break;
              }
              case "plan:exrm": {
                store.planExcludes = store.planExcludes.filter((x) => x !== _data.path);
                refresh?.();
                break;
              }
              case "pw:toggle": {
                const id = _data.id ?? "";
                store.pwShown[id] = !store.pwShown[id];
                refresh?.();
                break;
              }
              case "target:test": {
                const t = store.targets[store.selectedTargetIdx ?? 0];
                if (!t) { toast("select a target row first", "warn"); break; }
                const remote = t.kind === "rclone" ? `${t.ref}:` : `local:${t.ref}`;
                toast(`testing ${t.name}…`, "info");
                void client.rpc("target.test", { remote }).then(() => toast(`${t.name} is reachable`, "good"))
                  .catch((e) => toast(`${t.name}: ${e}`, "bad"));
                break;
              }
              case "target:new":
                void (async () => {
                  if (!store.remoteTypes.length) {
                    try { store.remoteTypes = await client.rpc("target.types") as typeof store.remoteTypes; } catch { /* daemon old */ }
                  }
                  openModal("new-remote");
                })();
                break;
              case "target:import":
                void client.rpc("target.importConf").then((r) => {
                  const n = (r as { imported?: string[] }).imported?.length ?? 0;
                  toast(n ? `imported ${n} remote(s)` : "nothing new to import", n ? "good" : "info");
                  void refreshAll();
                }).catch((e) => toast(`import: ${e}`, "bad"));
                break;
              case "target:about":
                void (async () => {
                  await Promise.all(store.targets.map(async (t) => {
                    const remote = t.kind === "rclone" ? t.ref : `local:${t.ref}`;
                    try { store.about[t.ref] = await client.rpc("target.about", { remote }) as never; }
                    catch { store.about[t.ref] = "error"; }
                  }));
                  store.notify();
                })();
                break;
              case "target:authorize":
                void (async () => {
                  try {
                    const sel = store.remoteTypes[Number(store.form["remote-type-i"] ?? 0)];
                    if (!sel) return;
                    const r = await client.rpc<{ flowId: number }>("target.authorizeStart", { type: sel.type });
                    store.authState = { flowId: r.flowId, state: "waiting" }; refresh?.();
                    for (let i = 0; i < 150; i++) {
                      await new Promise((res) => setTimeout(res, 2000));
                      const p = await client.rpc<{ state: string; token?: string }>("target.authorizePoll", { flowId: r.flowId });
                      if (p.state === "done") {
                        store.authState = { flowId: r.flowId, state: "done", token: p.token };
                        refresh?.(); return;
                      }
                    }
                  } catch (e) { store.authState = null; formErr(`authorize: ${e}`); }
                })();
                break;
              case "sync:new": {
                try {
                  store.targets = await client.rpc("target.list") as typeof store.targets;
                  if (!store.remoteTypes.length) store.remoteTypes = await client.rpc("target.types") as typeof store.remoteTypes;
                } catch { /* offline */ }
                openModal("new-sync"); break;
              }

              case "rp:browse": void pickInto("rp-path"); break;
              case "sync:browse": void pickInto("sync-local"); break;
              case "sync:run": {
                const s = store.syncs[store.selectedSyncIdx ?? 0];
                if (!s) { toast("select a sync", "warn"); break; }
                void client.rpc("sync.runNow", { id: s.id }).then(() => toast(`sync ${s.name} started`, "info"))
                  .catch((e) => toast(`sync: ${e}`, "bad"));
                break;
              }
              case "sync:delete": {
                const s = store.syncs[store.selectedSyncIdx ?? 0];
                if (!s) { toast("select a sync", "warn"); break; }
                void client.rpc("sync.delete", { id: s.id }).then(() => refreshAll())
                  .catch((e) => toast(`delete: ${e}`, "bad"));
                break;
              }
              case "snap:refresh": void loadSnapshots(); break;
              case "snap:mount": {
                const plan = store.plans.find((p) => p.id === store.snapshotsPlanId);
                if (!plan) { toast("pick a plan", "warn"); break; }
                void (async () => {
                  try {
                    const r = await client.rpc<{ mountPoint: string }>("mount.start", { repositoryId: plan.repositoryId });
                    store.mounts[plan.repositoryId] = r.mountPoint;
                    toast(`mounted at ${r.mountPoint}`, "good");
                  } catch (e) { toast(`mount: ${e}`, "bad"); }
                  store.notify();
                })();
                break;
              }
              case "snap:catalog": {
                const s = store.snapshots[store.selectedSnapIdx ?? 0];
                const plan = store.plans.find((p) => p.id === store.snapshotsPlanId);
                if (!s || !plan) { toast("select a snapshot", "warn"); break; }
                void vizSnapshot(store.selectedSnapIdx ?? 0);
                break;
              }
              case "snap:browse": {
                const s = store.snapshots[store.selectedSnapIdx ?? 0];
                const plan = store.plans.find((p) => p.id === store.snapshotsPlanId);
                if (!s || !plan) { toast("select a snapshot", "warn"); break; }
                store.browseRepoId = plan.repositoryId;
                store.browseStack = [];
                store.browseItems = [];
                openModal("browse");
                void browseTo(s.id, s.id.slice(0, 8));
                break;
              }
              case "browse:up": {
                store.browseStack.pop();
                const top = store.browseStack[store.browseStack.length - 1];
                if (top) void browseTo(top.objectId, null);
                break;
              }
              case "browse:enter": {
                const e = store.browseItems[store.selectedBrowseIdx ?? 0];
                if (!e?.isDir) { toast("pick a directory", "warn"); break; }
                void browseTo(e.objectId, e.name);
                break;
              }
              case "browse:restore": {
                const e = store.browseItems[store.selectedBrowseIdx ?? 0];
                if (!e) { toast("select an entry", "warn"); break; }
                void (async () => {
                  const dest = await downdraft.pickFolder?.({});
                  const dir = dest?.[0];
                  if (!dir) return;
                  try {
                    await client.rpc("restore.selective", {
                      repositoryId: store.browseRepoId,
                      items: [{ objectId: e.objectId, name: e.name }],
                      targetDir: dir,
                    });
                    toast(`restoring ${e.name} → ${dir}`, "good"); closeModal();
                  } catch (x) { formErr(String(x)); }
                })();
                break;
              }
              case "viz:snap": {
                const idx = Number(store.form["viz-snap-i"] ?? store.selectedSnapIdx ?? 0);
                void vizSnapshot(idx);
                break;
              }
              case "disk:scan": {
                const path = store.form["disk-path"] ?? store.diskScanPath ?? "/home";
                store.diskScanPath = path;
                void (async () => {
                  try {
                    store.diskTree = await client.rpc("disk.scan", { paths: [path] }) as never;
                  } catch (e) { toast(`scan: ${e}`, "bad"); }
                  store.notify();
                })();
                break;
              }
              case "snap:restore": {
                const s = store.snapshots[store.selectedSnapIdx ?? 0];
                if (!s) { toast("select a snapshot row first", "warn"); break; }
                const plan = store.plans.find((p) => p.id === store.snapshotsPlanId);
                openModal("restore", { snapshotId: s.id, source: s.source, repositoryId: plan?.repositoryId ?? "" });
                break;
              }
              case "repo:browse": void pickInto("repo-path"); break;
              case "src:browse": void pickInto("plan-src"); break;
              case "restore:browse": void pickInto("restore-dir"); break;
              case "modal:ok": void submitModal(); break;
              case "modal:cancel": closeModal(); break;
              default:
                if (verb.startsWith("pw:verify:")) {
                  const id = verb.slice("pw:verify:".length);
                  const repo = store.repositories.find((r) => r.id === id);
                  if (repo) openModal("unlock-repo", { id, name: repo.name, verify: "1" });
                }
                break;
            }
          }
        },
      }),
    );

    void ensureDaemon(client).then(refreshAll);
  },

  mcp: (ctx) =>
    createAppMcp({
      appId: "downdraft-redoubt",
      surface: () => ctx.surface,
      getUiState: () => ({
        page: store.page,
        daemonConnected: store.daemonConnected,
        plans: store.plans.length,
        repositories: store.repositories.length,
        targets: store.targets.length,
        syncs: store.syncs.length,
        jobs: store.jobs.length,
        lastError: store.lastError,
        toasts: store.toasts.map((t) => t.message),
        modal: store.modal,
        formError: store.formError,
        busy: store.busy,
        remoteTypes: store.remoteTypes.length,
        form: Object.fromEntries(Object.entries(store.form)
          .map(([k, v]) => [k, /pw|pass|secret|token/i.test(k) ? "***" : v])),
      }),
      tools: [
        {
          def: {
            name: "daemon_status",
            description: "Daemon connection + version + binary resolution state.",
            inputSchema: { type: "object", properties: {} },
          },
          handler: () => jsonResult({ connected: store.daemonConnected, status: store.status }),
        },
        {
          def: {
            name: "daemon_rpc",
            description: "Call an arbitrary redoubtd RPC method (test surface).",
            inputSchema: {
              type: "object",
              properties: { method: { type: "string" }, params: {} },
              required: ["method"],
            },
          },
          handler: async (p) => {
            try { return jsonResult({ ok: true, result: await client.rpc(String(p.method), p.params) }); }
            catch (e) { return jsonResult({ ok: false, error: String(e) }); }
          },
        },
        {
          def: {
            name: "ui_nav",
            description: "Navigate to a page (overview|plans|targets|snapshots|sync|settings).",
            inputSchema: {
              type: "object",
              properties: { page: { type: "string" } },
              required: ["page"],
            },
          },
          handler: (p) => {
            navTo(String(p.page) as PageId);
            return jsonResult({ page: store.page });
          },
        },
        {
          def: {
            name: "ui_action",
            description:
              "Dispatch a UI verb through the same handler a button/dropdown click takes " +
              "(e.g. 'repo:new', 'modal:ok', 'pop:pick' with {id,value,i}). Optional " +
              "'fields' object is merged into the modal form first.",
            inputSchema: {
              type: "object",
              properties: { verb: { type: "string" }, data: {}, fields: {} },
              required: ["verb"],
            },
          },
          handler: async (p) => {
            if (!uiAction) return jsonResult({ ok: false, error: "ui not mounted" });
            if (p.fields && typeof p.fields === "object") {
              Object.entries(p.fields as Record<string, unknown>).forEach(([k, v]) => { store.form[k] = String(v); });
            }
            uiAction(String(p.verb), (p.data as Record<string, string>) ?? {});
            // handleVerb is async — let in-flight RPCs settle before reporting.
            await new Promise((r) => setTimeout(r, 300));
            return jsonResult({ ok: true, modal: store.modal, formError: store.formError });
          },
        },
        {
          def: {
            name: "ui_dom",
            description: "Return the current shell HTML (what the doc renders).",
            inputSchema: { type: "object", properties: {} },
          },
          handler: () => jsonResult({ html: shellHtml() }),
        },
        {
          def: {
            name: "ui_key",
            description:
              "Inject a key event into the doc through the same path OS key events take " +
              "(focus traversal, text input, Enter/Space activation). 'key' is a W3C " +
              "UI-Events key string ('Tab', 'Enter', ' ', 'a'…); 'text' inserts into " +
              "inputs; 'shift' sends Shift+key.",
            inputSchema: {
              type: "object",
              properties: {
                key: { type: "string" },
                code: { type: "string" },
                text: { type: "string" },
                up: { type: "boolean" },
                shift: { type: "boolean" },
              },
              required: ["key"],
            },
          },
          handler: (p) => {
            if (!uiKey) return jsonResult({ ok: false, error: "ui not mounted" });
            uiKey(!p.up, String(p.key), {
              code: p.code as string | undefined,
              text: p.text as string | undefined,
              mods: p.shift ? ["Shift"] : undefined,
            });
            return jsonResult({ ok: true });
          },
        },
      ],
    }),
};
