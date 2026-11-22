// ============================================================================
// pages.ts — document markup for the app shell: sidebar nav + page region.
// Each page renders from `store` and is re-rendered via setInnerHtml on
// store.notify(). Phase-1 skeleton: real daemon state where wired, empty
// states elsewhere.
// ============================================================================

import * as kit from "@downdraft/engine/libraries/html-ui-kit";
import { PAGES, remoteTypeOptions, store, type PageId, type SunNode } from "./store";
import type { Plan } from "./protocol";

// Anableps-derived design system: deep-ink dark, teal accent, mono stat
// chrome. KIT_CSS supplies --dd-* tokens; we re-map them here so the kit
// widgets (tables, inputs, dropdowns, modals, toasts) pick up the palette
// without per-widget overrides.
export const APP_CSS = `
  :root {
    --dd-bg: #111111;      --dd-panel: #191919;   --dd-panel2: #212121;
    --dd-sink: #0b0b0b;    --dd-line: #282828;    --dd-line2: #3a3a3a;
    --dd-text: #e8e8e6;    --dd-dim: #9b9b97;     --dd-faint: #63635f;
    --dd-accent: #5adbc8;  --dd-accent-bg: #16312b;
    --dd-good: #7ddf9e;    --dd-warn: #f0b45c;    --dd-bad: #f2708a;
    --dd-blue: #7aa8f0;    --rd-mono: "UbuntuMono", "Hack", monospace;
  }
  body { font-family: "UbuntuSans", sans-serif; font-size: 13px;
    background: var(--dd-bg); color: var(--dd-text);
    display:flex; flex-direction:column; height:100vh; }

  /* ── shell: rail + main ── */
  /* The in-window menubar sits inside the doc above #rd-root, so the shell
     is sized by a flex chain off body (100vh), not by its own vh — a bare
     100vh shell overflows by the menubar's height: the bottom row clips
     and the root viewport becomes scrollable. min-height:0 links let
     .rd-content scroll internally instead of pushing document overflow
     to the viewport scroller (which scrolls the WHOLE window — sidebar
     and topbar included). */
  #rd-root { flex:1; min-height:0; display:flex; flex-direction:column;
    position:relative; /* containing block for .dd-toasts — Blitz doesn't
      reliably paint absolutely-positioned nodes that fall back to the
      initial containing block */ }
  /* Toast stack sits below the topbar so it never covers the live
     running-backup chip. */
  .dd-toasts { top:76px; }
  .rd-shell { flex:1; min-height:0; display:flex; width:100%;
    overflow:hidden; background:var(--dd-bg); }
  .rd-side { width:200px; min-width:200px; background:#151515;
    border-right:1px solid var(--dd-line); display:flex; flex-direction:column; }
  .rd-brand { padding:20px 18px 14px; border-bottom:1px solid var(--dd-line); }
  .rd-brand-name { font-size:15px; font-weight:bold; letter-spacing:0.4px; }
  .rd-brand-sub { font-size:10px; color:var(--dd-faint); letter-spacing:1.6px;
    text-transform:uppercase; margin-top:2px; }
  .rd-navwrap { padding:10px 8px; display:flex; flex-direction:column; gap:2px; }
  .rd-nav { display:flex; align-items:center; gap:10px; padding:8px 10px;
    border-radius:7px; color:var(--dd-dim); font-size:13px; }
  .rd-nav:hover { background:var(--dd-panel); color:var(--dd-text); }
  .rd-nav:focus { outline:1px solid var(--dd-accent); outline-offset:-1px;
    background:var(--dd-panel); color:var(--dd-text); }
  .rd-nav[data-on="true"] { background:var(--dd-accent-bg); color:var(--dd-accent); }
  .rd-navicon { width:18px; display:flex; align-items:center; justify-content:center; }
  .rd-navicon svg { display:block; }
  .rd-sidefoot { margin-top:auto; padding:12px 14px; border-top:1px solid var(--dd-line); }
  .rd-stat { display:flex; justify-content:space-between; font-size:11px;
    color:var(--dd-dim); padding:2px 0; font-family:var(--rd-mono); }
  .rd-stat b { color:var(--dd-text); font-weight:normal; }
  .rd-stat[data-s="ok"] b { color:var(--dd-good); }
  .rd-stat[data-s="bad"] b { color:var(--dd-bad); }
  .rd-main { flex:1; display:flex; flex-direction:column; min-width:0; min-height:0; }
  .rd-topbar { display:flex; align-items:center; gap:12px; padding:12px 20px;
    border-bottom:1px solid var(--dd-line); background:var(--dd-panel); min-height:52px; }
  .rd-title { font-size:15px; font-weight:bold; }
  .rd-sub { font-size:11px; color:var(--dd-faint); }
  .rd-spacer { flex:1; }
  .rd-topstat { font-family:var(--rd-mono); font-size:12px; color:var(--dd-dim); }
  /* Running-job chip — visible on every page so a backup never looks dead. */
  .rd-jobchip { display:flex; align-items:center; gap:8px; padding:5px 12px;
    background:var(--dd-accent-bg); border:1px solid var(--dd-accent);
    border-radius:8px; }
  .rd-jobchip-txt { font-size:11px; color:var(--dd-accent); max-width:260px;
    overflow:hidden; white-space:nowrap; }
  .rd-jobchip-bar { width:90px; }
  /* Plans table: running state + target availability. */
  .rd-runstate { display:inline-flex; align-items:center; gap:6px;
    color:var(--dd-accent); font-size:11px; }
  .rd-tgt { font-size:11px; padding:1px 8px; border-radius:8px; }
  .rd-tgt.ok { color:#7fc8a9; background:#16301f; }
  .rd-tgt.bad { color:#f0a8a0; background:#3a1d1d; }
  .rd-card-big { font-size:22px; font-family:var(--rd-mono); color:var(--dd-text); }
  .rd-statcard { min-width:150px; flex:0 1 auto; }
  /* Masked password field + reveal toggle. */
  .rd-pwrow { display:flex; gap:6px; align-items:stretch; }
  .rd-pweye { padding:5px 10px; font-size:10px; color:var(--dd-dim);
    min-width:42px; text-align:center; }
  /* Exclusion chips in the plan modal. */
  .rd-chiprow { display:flex; flex-wrap:wrap; gap:6px; margin-bottom:6px; }
  .rd-chip { padding:3px 9px; border-radius:10px; background:var(--dd-panel2);
    border:1px solid var(--dd-line2); font-size:11px; color:var(--dd-dim); }
  .rd-chip b { color:var(--dd-bad); font-weight:normal; }
  .rd-chip:hover { border-color:var(--dd-bad); }
  /* min-height:0 lets the content scroll inside the flex column instead of
     growing .rd-main past the viewport — without it the document overflow
     propagates to the viewport scroller and the WHOLE window (sidebar +
     topbar) scrolls. The kit's .dd-scroll box styling is stripped — the
     content region is part of the shell, not a sunken card. */
  .rd-content { flex:1; min-height:0; overflow-y:auto; padding:16px 20px;
    scrollbar-width:none; }
  .rd-content.dd-scroll { border:none; border-radius:0; background:transparent;
    padding:16px 20px; }

  /* ── page chrome ── */
  .rd-h { font-size:13px; font-weight:600; color:var(--dd-text);
    margin-bottom:12px; letter-spacing:0; }
  .rd-cards { display:flex; flex-wrap:wrap; gap:14px; align-items:flex-start; }
  .rd-card { background:var(--dd-panel); border:1px solid var(--dd-line);
    border-radius:12px; padding:16px; min-width:240px; flex:1;
    display:flex; flex-direction:column; gap:6px; }
  .rd-card[data-alert="warn"] { border-color:#5a4420; }
  .rd-card-t { font-size:13px; color:var(--dd-text); font-weight:600;
    letter-spacing:0; text-transform:none; }
  .rd-card-m { font-size:11px; color:var(--dd-dim); font-family:var(--rd-mono); }
  .rd-empty { padding:12px 0; color:var(--dd-faint); font-size:13px; }
  .rd-warn { color:var(--dd-warn); }
  .rd-err { color:var(--dd-bad); }
  .rd-ok { color:var(--dd-good); }

  /* Settings — a row of stacked cards, not a bare kv dump. */
  .rd-setwrap { display:flex; flex-wrap:wrap; gap:14px;
    align-items:flex-start; max-width:1100px; }
  .rd-setcard { flex:1 1 300px; gap:8px; }
  .rd-setrow { display:flex; justify-content:space-between; gap:14px;
    font-size:12px; }
  .rd-setrow span { color:var(--dd-dim); }
  .rd-setrow b { font-weight:normal; color:var(--dd-text);
    font-family:var(--rd-mono); text-align:right;
    overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }

  /* Protection strip — the one bright element on Overview. A single
     statement card: state word on the left, metrics separated by quiet
     dividers on the right. */
  .rd-protect { display:flex; align-items:center; gap:0;
    background:var(--dd-panel); border:1px solid var(--dd-line);
    border-radius:12px; padding:18px 20px; }
  .rd-protect-state { font-size:20px; font-weight:600; padding-right:20px; }
  .rd-protect-state.ok { color:var(--dd-good); }
  .rd-protect-state.warn { color:var(--dd-warn); }
  .rd-protect-state.idle { color:var(--dd-text); }
  .rd-protect-sub { font-size:11px; color:var(--dd-dim); margin-top:3px; }
  .rd-pm { padding:0 20px; border-left:1px solid var(--dd-line); }
  .rd-pm:first-of-type { border-left:none; }
  .rd-pm-v { font-size:15px; font-family:var(--rd-mono); color:var(--dd-text); }
  .rd-pm-v.ok { color:var(--dd-good); }
  .rd-pm-v.bad { color:var(--dd-bad); }
  .rd-pm-l { font-size:11px; color:var(--dd-faint); margin-top:3px; }

  /* ── kit table: quiet headers, readable body ── */
  .dd-table th { font-size:11px; letter-spacing:0; text-transform:none;
    color:var(--dd-faint); font-family:var(--rd-mono); font-weight:normal;
    border-bottom:1px solid var(--dd-line); }
  .dd-table td { font-size:12px; border-bottom:1px solid rgba(40,40,40,0.5); }
  .dd-table tr:hover td { background:var(--dd-panel2); }
  .dd-table tr[data-on="true"] td { background:var(--dd-accent-bg); color:var(--dd-accent); }
  .dd-table td:last-child, .dd-table th:last-child { font-family:var(--rd-mono); }

  /* ── kit overrides ── */
  .dd-input, .dd-ddbtn { background:var(--dd-sink); border:1px solid var(--dd-line);
    border-radius:7px; }
  .dd-input:focus { border-color:var(--dd-accent); }
  /* Kit default button hovers/table accents are navy-tinted; re-tone to the
     neutral ramp. */
  .dd-btn:hover { background:#2a2a2a; border-color:#484848; }
  .dd-btn:active { background:#333333; }
  .dd-btn[data-kind="accent"]:hover { background:#1d4037; }
  .dd-list .dd-li { color:var(--dd-text); }
  .dd-list .dd-li[data-on="true"] { background:var(--dd-accent-bg); color:var(--dd-accent); }

  /* Section labels — sentence-case headings, not tracked caps. */
  .dd-section { font-size:13px; letter-spacing:0; text-transform:none;
    color:var(--dd-text); font-family:"UbuntuSans",sans-serif; font-weight:600;
    margin-bottom:8px; }
  /* Heading row with right-aligned actions (Targets, Plans). */
  .rd-sectrow { display:flex; align-items:center; gap:8px; margin-bottom:10px; }
  .rd-sectrow .dd-section { margin-bottom:0; }

  /* Dropdown popover layer. The pinned Blitz rev paints strictly in DOM
     order — position:absolute does NOT stack above later siblings, so an
     in-place .dd-menu gets covered by any opaque field that follows it
     (and its own bg never paints). Fix: dropdown buttons emit no inline
     menu; the open menu is rendered LAST in the document (.rd-popwrap)
     positioned over the button — same convention as kit's ctxwrap/modal. */
  .rd-popwrap { position:absolute; }
  .rd-popback { position:absolute; left:-5000px; top:-5000px; width:11000px; height:11000px; }
  .rd-popmenu { position:relative; background:#1f1f1f;
    border:1px solid var(--dd-line2); border-radius:8px; padding:4px; }
  .rd-popi { padding:6px 10px; font-size:12px; border-radius:5px; color:var(--dd-text); }
  .rd-popi:hover { background:var(--dd-panel2); }
  .rd-popi[data-on="true"] { color:var(--dd-accent); background:rgba(90,219,200,0.10); }

  /* Modal forms — wider dialog, breathing room between fields, quieter
     labels. */
  .dd-modal .dd-dlg { width:460px; margin-left:-230px; }
  .dd-dlg .dd-field { margin-bottom:13px; gap:5px; }
  .dd-dlg .dd-lbl { color:var(--dd-dim); font-size:12px; }
  .dd-dlg .dd-dtitle { font-size:14px; font-weight:600; margin-bottom:14px; }
`;

function esc(s: string): string {
  return kit.esc(s);
}

export function fmtBytes(n: number | null | undefined): string {
  if (n === null || n === undefined) return "—";
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  let v = n, i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return `${v.toFixed(v >= 100 || i === 0 ? 0 : 1)} ${units[i]}`;
}

export function fmtTime(ms: number | null | undefined): string {
  if (!ms) return "—";
  return new Date(ms).toLocaleString();
}

// Inline-stroke SVGs (feather-style) — font-glyph icons tofu in the Blitz
// font chain; currentColor inherits the nav dim/accent states.
const ICON = (paths: string): string =>
  `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${paths}</svg>`;

const NAV_ICONS: Record<PageId, string> = {
  overview: ICON(`<rect x="3" y="3" width="7" height="9" rx="1"/><rect x="14" y="3" width="7" height="5" rx="1"/><rect x="14" y="12" width="7" height="9" rx="1"/><rect x="3" y="16" width="7" height="5" rx="1"/>`),
  plans: ICON(`<path d="M12 2 2 7l10 5 10-5-10-5z"/><path d="m2 17 10 5 10-5"/><path d="m2 12 10 5 10-5"/>`),
  targets: ICON(`<circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="5"/><circle cx="12" cy="12" r="1.5"/>`),
  snapshots: ICON(`<path d="M3 3v5h5"/><path d="M3.05 13A9 9 0 1 0 6 5.3L3 8"/><path d="M12 7v5l4 2"/>`),
  files: ICON(`<path d="M21.21 15.89A10 10 0 1 1 8 2.83"/><path d="M22 12A10 10 0 0 0 12 2v10z"/>`),
  sync: ICON(`<polyline points="17 1 21 5 17 9"/><path d="M3 11V9a4 4 0 0 1 4-4h14"/><polyline points="7 23 3 19 7 15"/><path d="M21 13v2a4 4 0 0 1-4 4H3"/>`),
  settings: ICON(`<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/>`),
};

/** One-line explainers under each topbar title — the plan/snapshot/sync
 *  distinction is the app's core vocabulary; every page names what it is. */
const PAGE_SUBS: Record<PageId, string> = {
  overview: "what's happening right now",
  plans: "scheduled jobs that snapshot folders into a repository",
  targets: "where backups live — repositories and remotes",
  snapshots: "restore points created by backup jobs",
  files: "browse snapshot contents and local disk usage",
  sync: "keep a folder mirrored to a remote — no snapshots, no encryption",
  settings: "daemon, binaries, and diagnostics",
};

const PAGE_TITLES: Record<PageId, string> = Object.fromEntries(
  PAGES.map((p) => [p.id, p.title])
) as Record<PageId, string>;

// ── dropdowns ──────────────────────────────────────────────────────────────
// kit.dropdown renders its .dd-menu inline, which can't stack over later
// siblings under Blitz's DOM-order painting. rdDropdown keeps the same button
// but hoists the open menu to a doc-end popover layer (popoverHtml); the
// last-rendered options registry is what pop:open looks up.

export interface RdDropdownOpts {
  id: string; options: string[]; selected?: number; placeholder?: string;
  disabled?: boolean; width?: number;
}

const DD_LAST: Record<string, { options: string[]; selected?: number; disabled?: boolean }> = {};
export function lastDropdown(id: string) { return DD_LAST[id]; }

function rdDropdown(o: RdDropdownOpts): string {
  DD_LAST[o.id] = { options: o.options, selected: o.selected, disabled: o.disabled };
  const sel = o.selected !== undefined ? o.options[o.selected] : (o.placeholder ?? "Select…");
  return `<div class="dd-dd" id="${esc(o.id)}"` +
    `${o.width ? ` style="width:${o.width}px"` : ""}${o.disabled ? ` data-disabled="true"` : ""}>` +
    `<div class="dd-ddbtn" data-action="kit:press" data-verb="pop:open" data-id="${esc(o.id)}">` +
    `<span data-part="label">${esc(sel ?? "")}</span><span class="dd-caret">▾</span></div></div>`;
}

function popoverHtml(): string {
  const p = store.pop;
  if (!p) return "";
  const items = p.items.map((opt, i) =>
    `<div class="rd-popi" data-action="kit:press" data-verb="pop:pick" data-id="${esc(p.id)}" data-i="${i}"` +
    ` data-value="${esc(opt)}"${p.selected === i ? ` data-on="true"` : ""}>${esc(opt)}</div>`).join("");
  return `<div class="rd-popwrap" style="left:${p.x}px;top:${p.y}px;width:${p.w}px">` +
    `<div class="rd-popback" data-action="kit:press" data-verb="pop:close"></div>` +
    `<div class="rd-popmenu">${items}</div></div>`;
}

function sidebarHtml(): string {
  const items = PAGES.map((p) =>
    `<div class="rd-nav" data-action="nav" data-page="${p.id}" data-on="${store.page === p.id}" data-nav tabindex="0"><span class="rd-navicon">${NAV_ICONS[p.id]}</span>${esc(p.title)}</div>`
  ).join("");
  const s = store.status;
  return `<div class="rd-side">
    <div class="rd-brand">
      <div class="rd-brand-name">Redoubt</div>
      <div class="rd-brand-sub">encrypted backup</div>
    </div>
    <div class="rd-navwrap">${items}</div>
    <div class="rd-sidefoot" id="rd-conn">
      <div class="rd-stat" data-s="${store.daemonConnected ? "ok" : "bad"}"><span>daemon</span><b>${store.daemonConnected ? `pid ${s?.pid ?? "up"}` : "offline"}</b></div>
      <div class="rd-stat"><span>repos</span><b>${s?.counts.repositories ?? store.repositories.length}</b></div>
      <div class="rd-stat"><span>jobs</span><b>${s?.counts.plans ?? store.plans.length}</b></div>
      <div class="rd-stat"><span>syncs</span><b>${s?.counts.syncs ?? store.syncs.length}</b></div>
    </div>
  </div>`;
}

// ── pages ──

function schedText(p: Plan): string {
  const r = p.schedule?.rule;
  return !r ? "manual"
    : r.kind === "interval" ? `every ${r.everyMinutes}m`
    : r.kind === "hourly" ? "hourly"
    : r.kind === "daily" ? `daily ${String(r.hour).padStart(2, "0")}:${String(r.minute).padStart(2, "0")}`
    : "weekly";
}

/** Estimated next run — interval/hourly/daily only; null for manual. */
function nextRunAt(p: Plan): number | null {
  if (!p.enabled || !p.schedule?.rule) return null;
  const r = p.schedule.rule;
  const now = Date.now();
  if (r.kind === "interval" && r.everyMinutes) return (p.lastRunAt ?? 0) + r.everyMinutes * 60_000;
  if (r.kind === "hourly") return (p.lastRunAt ?? 0) + 3_600_000;
  if (r.kind === "daily") {
    const d = new Date();
    d.setHours(r.hour ?? 2, r.minute ?? 0, 0, 0);
    if (d.getTime() <= now) d.setDate(d.getDate() + 1);
    return d.getTime();
  }
  return null;
}

function fmtWhen(ts: number | null | undefined): string {
  if (!ts) return "—";
  const d = Date.now() - ts;
  if (d < 60_000) return "just now";
  if (d < 3_600_000) return `${Math.round(d / 60_000)}m ago`;
  if (d < 86_400_000) return `${Math.round(d / 3_600_000)}h ago`;
  return new Date(ts).toLocaleDateString();
}

function fmtUntil(ts: number | null): string {
  if (!ts) return "—";
  const d = ts - Date.now();
  if (d <= 0) return "due now";
  if (d < 3_600_000) return `in ${Math.round(d / 60_000)}m`;
  if (d < 86_400_000) return `in ${Math.round(d / 3_600_000)}h`;
  return new Date(ts).toLocaleDateString();
}

function overviewPage(): string {
  const running = store.jobs.filter((j) => j.state === "running" || j.state === "queued");
  const recent = store.jobs
    .filter((j) => j.state !== "running" && j.state !== "queued")
    .sort((a, b) => (b.endedAt ?? b.startedAt) - (a.endedAt ?? a.startedAt))
    .slice(0, 6);

  // ── protection strip: the state word + its supporting metrics ──
  const lastBackup = Math.max(0, ...store.plans.map((p) => p.lastRunAt ?? 0)) || null;
  const nextRun = store.plans.map(nextRunAt).filter((t): t is number => t !== null).sort()[0] ?? null;
  const lastFailed = recent.find((j) => j.state === "failed" || j.state === "cancelled");
  const enabled = store.plans.filter((p) => p.enabled).length;
  const reposOk = store.repositories.filter((r) => r.available !== false).length;
  const anyRun = running.length > 0;
  const state = !store.plans.length ? { w: "Nothing to protect", c: "idle",
      s: "Create a backup job to start taking snapshots." }
    : anyRun ? { w: "Backing up", c: "ok",
      s: `${running.length} job${running.length === 1 ? "" : "s"} in progress.` }
    : lastFailed ? { w: "Attention needed", c: "warn",
      s: `Last ${lastFailed.kind} ${lastFailed.state} — ${lastFailed.error || lastFailed.message || "see Backup Jobs."}` }
    : lastBackup ? { w: "Protected", c: "ok",
      s: `${enabled} job${enabled === 1 ? "" : "s"} watching ${store.plans.reduce((a, p) => a + p.sources.length, 0)} folder${store.plans.reduce((a, p) => a + p.sources.length, 0) === 1 ? "" : "s"}.` }
    : { w: "Never backed up", c: "warn",
      s: `${enabled} job${enabled === 1 ? "" : "s"} configured but no snapshots yet — run one now.` };
  const stats = `<div class="rd-protect">
    <div><div class="rd-protect-state ${state.c}">${state.w}</div>
      <div class="rd-protect-sub">${esc(state.s)}</div></div>
    <div class="rd-spacer"></div>
    <div class="rd-pm"><div class="rd-pm-v">${lastBackup ? fmtWhen(lastBackup) : "never"}</div>
      <div class="rd-pm-l">last snapshot</div></div>
    <div class="rd-pm"><div class="rd-pm-v">${fmtUntil(nextRun)}</div>
      <div class="rd-pm-l">next run</div></div>
    <div class="rd-pm"><div class="rd-pm-v ${reposOk < store.repositories.length ? "bad" : "ok"}">${reposOk}/${store.repositories.length}</div>
      <div class="rd-pm-l">targets ready</div></div>
  </div>`;

  const banners = [
    ...store.passwordDue.map((id) => {
      const repo = store.repositories.find((r) => r.id === id);
      return `<div class="rd-card" data-alert="warn">
        <div class="rd-card-t">Password check due — ${esc(repo?.name ?? id.slice(0, 8))}</div>
        <div class="rd-card-m">Re-enter the passphrase to confirm you remember it.</div>
        <div class="dd-row">${kit.button({ id: `pw-verify-${id}`, label: "Verify now", action: `pw:verify:${id}` })}</div>
      </div>`;
    }),
    ...(store.storageWarn
      ? [`<div class="rd-card" data-alert="warn">
          <div class="rd-card-t">Storage warning</div>
          <div class="rd-card-m">${esc(store.storageWarn)}</div></div>`]
      : []),
    ...(lastFailed
      ? [`<div class="rd-card" data-alert="warn">
          <div class="rd-card-t">Last job ${esc(lastFailed.state)}</div>
          <div class="rd-card-m">${esc(lastFailed.error || lastFailed.message || "")}</div></div>`]
      : []),
  ].join("");

  const active = running.length
    ? `<div class="rd-cards">${running.map((j) => `<div class="rd-card"><div class="rd-card-t">${esc(jobLabel(j))}</div>
        ${kit.progressBar({ value: j.progress * 100 })}
        <div class="rd-card-m">${esc(j.message)}</div></div>`).join("")}</div>`
    : `<div class="rd-empty">Nothing running — backups show here while they work.</div>`;

  const planRows = store.plans.map((p) => {
    const repo = store.repositories.find((r) => r.id === p.repositoryId);
    const lastJob = store.jobs.filter((j) => j.planId === p.id && j.state !== "running" && j.state !== "queued")
      .sort((a, b) => (b.endedAt ?? b.startedAt) - (a.endedAt ?? a.startedAt))[0];
    const st = !p.enabled ? "paused"
      : lastJob?.state === "failed" ? "failed"
      : p.lastRunAt ? "ok" : "never run";
    return [p.name, schedText(p), fmtWhen(p.lastRunAt), fmtUntil(nextRunAt(p)), repo?.name ?? "?", st];
  });

  const recentRows = recent.map((j) => {
    const plan = store.plans.find((p) => p.id === j.planId);
    return [j.kind, plan?.name ?? j.planId?.slice(0, 8) ?? "—",
      fmtWhen(j.endedAt ?? j.startedAt), j.state];
  });

  return `${banners ? `<div class="rd-cards">${banners}</div>${kit.spacer(10)}` : ""}
    ${stats}
    ${kit.spacer(18)}
    ${kit.sectionLabel("Running now")}
    ${active}
    ${kit.spacer(18)}
    <div class="rd-sectrow">${kit.sectionLabel("Backup jobs")}
      <div class="rd-spacer"></div>
      <div class="dd-row" style="gap:8px">
        ${kit.button({ id: "btn-new-repo-ov", label: "New Repository…", action: "repo:new" })}
        ${kit.button({ id: "btn-new-plan", label: "New Backup Job…", kind: "accent", action: "plan:new" })}
      </div>
    </div>
    ${planRows.length
      ? kit.dataTable({ cols: ["Job", "Schedule", "Last run", "Next", "Repository", "Status"], rows: planRows })
      : `<div class="rd-empty">No backup jobs yet — create one to start protecting your files.</div>`}
    ${recentRows.length ? `${kit.spacer(18)}${kit.sectionLabel("Recent activity")}
      ${kit.dataTable({ cols: ["Job kind", "Job", "Finished", "Result"], rows: recentRows })}` : ""}`;
}

function plansPage(): string {
  const rows = store.plans.map((p) => {
    const repo = store.repositories.find((r) => r.id === p.repositoryId);
    const running = store.jobs.find((j) => j.planId === p.id && j.state === "running");
    const stateCell = running
      ? { html: `<span class="rd-runstate">${kit.spinner({ size: 11 })} ${Math.round(running.progress * 100)}%</span>` }
      : p.enabled ? "on" : "off";
    const tgt = repo === undefined
      ? "—"
      : { html: `<span class="rd-tgt ${repo.available === false ? "bad" : "ok"}">${repo.available === false ? "missing" : "ready"}</span>` };
    return [
      p.name,
      p.sources.map((s) => s.path).join(", "),
      repo?.name ?? "?",
      schedText(p),
      p.lastRunAt ? fmtWhen(p.lastRunAt) : "never",
      tgt,
      stateCell,
    ];
  });
  return `<div class="rd-sectrow">
      ${kit.sectionLabel(store.plans.length ? `${store.plans.length} job${store.plans.length === 1 ? "" : "s"}` : "Backup jobs")}
      <div class="rd-spacer"></div>
      <div class="dd-row" style="gap:8px">
        ${kit.button({ id: "btn-edit-plan", label: "Edit…", action: "plan:edit", disabled: !store.plans.length })}
        ${kit.button({ id: "btn-run-plan", label: "Run now", action: "plan:run", disabled: !store.plans.length })}
        ${kit.button({ id: "btn-del-plan", label: "Delete…", kind: "danger", action: "plan:delete", disabled: !store.plans.length })}
        ${kit.button({ id: "btn-new-plan", label: "New Job…", kind: "accent", action: "plan:new" })}
      </div>
    </div>
    ${store.plans.length
      ? kit.dataTable({ id: "plans-table", cols: ["Name", "Sources", "Repository", "Schedule", "Last run", "Target", "State"], rows, selected: store.selectedPlanIdx })
      : `<div class="rd-empty">No backup jobs yet — a job snapshots a folder into a repository on a schedule.</div>`}`;
}

function targetsPage(): string {
  const repoRows = store.repositories.map((r) => [
    r.name,
    r.location.provider === "filesystem" ? `fs: ${r.location.path}` : `rclone: ${r.location.remote}:${r.location.path}`,
  ]);
  const tgtRows = store.targets.map((t) => {
    const a = store.about[t.ref];
    const space = a === "error" ? "error" : a && a.free !== undefined ? `${fmtBytes(a.free)} free of ${fmtBytes(a.total)}` : "—";
    return [t.name, t.kind, t.ref, space];
  });
  const addRepo = store.repositories.length
    ? `<div class="dd-row" style="gap:8px">
        ${kit.button({ id: "btn-recovery", label: "Recovery Key…", action: "repo:recovery" })}
        ${kit.button({ id: "btn-new-repo", label: "New Repository…", kind: "accent", action: "repo:new" })}
      </div>`
    : kit.button({ id: "btn-new-repo", label: "New Repository…", kind: "accent", action: "repo:new" });
  const tgtBtns = `<div class="dd-row" style="gap:8px">
    ${kit.button({ id: "btn-import-conf", label: "Import rclone.conf", action: "target:import" })}
    ${kit.button({ id: "btn-test-target", label: "Test", action: "target:test", disabled: !store.targets.length })}
    ${kit.button({ id: "btn-about", label: "Check free space", action: "target:about", disabled: !store.targets.length })}
    ${kit.button({ id: "btn-new-target", label: "Add Remote…", kind: "accent", action: "target:new" })}
  </div>`;
  return `<div class="rd-sectrow">${kit.sectionLabel("Repositories")}
      <div class="rd-spacer"></div>${addRepo}</div>
    ${repoRows.length
      ? kit.dataTable({ id: "repos-table", cols: ["Name", "Location"], rows: repoRows })
      : `<div class="rd-empty">No repositories yet — a repository is where encrypted snapshots live.</div>`}
    ${kit.spacer(18)}
    <div class="rd-sectrow">${kit.sectionLabel("Remotes & folders")}
      <div class="rd-spacer"></div>${tgtBtns}</div>
    ${tgtRows.length
      ? kit.dataTable({ id: "targets-table", cols: ["Name", "Kind", "Remote / Path", "Space"], rows: tgtRows })
      : `<div class="rd-empty">No remotes or folders configured — repositories and syncs point at these.</div>`}`;
}

function snapshotsPage(): string {
  const planOpts = store.plans.map((p) => p.name);
  const selIdx = Math.max(0, store.plans.findIndex((p) => p.id === store.snapshotsPlanId));
  const rows = store.snapshots.map((s) => [
    new Date(s.startTime).toLocaleString(),
    s.source,
    fmtBytes(s.sizeBytes),
    String(s.fileCount),
    s.id.slice(0, 10),
  ]);
  if (!store.plans.length) {
    return `<div class="rd-empty">No backup jobs yet — snapshots appear here after a job runs. Create one on the Backup Jobs page.</div>`;
  }
  const list = store.snapshotsLoading
    ? `<div class="rd-empty">${kit.spinner({})} loading…</div>`
    : store.snapshots.length
      ? kit.dataTable({ id: "snap-table", cols: ["When", "Source", "Size", "Files", "ID"], rows })
      : `<div class="rd-empty">${store.snapshotsPlanId ? "No snapshots for this job yet." : "Select a backup job to see its snapshots."}</div>`;
  return `<div class="dd-row" style="gap:8px;align-items:center">
      ${rdDropdown({ id: "snap-plan", options: planOpts, selected: store.snapshotsPlanId ? selIdx : undefined, placeholder: "Select backup job…" })}
      ${kit.button({ id: "btn-snap-refresh", label: "Refresh", action: "snap:refresh", disabled: !store.snapshotsPlanId })}
      <div class="rd-spacer"></div>
      ${kit.button({ id: "btn-snap-restore", label: "Restore Selected…", action: "snap:restore", disabled: !store.snapshots.length })}
      ${kit.button({ id: "btn-snap-browse", label: "Browse…", action: "snap:browse", disabled: !store.snapshots.length })}
      ${kit.button({ id: "btn-snap-mount", label: "Mount All", action: "snap:mount", disabled: !store.snapshotsPlanId })}
      ${kit.button({ id: "btn-snap-catalog", label: "Index Contents", action: "snap:catalog", disabled: !store.snapshots.length })}
    </div>
    ${kit.spacer(10)}
    ${list}`;
}

// ── Filelight-style sunburst ──

const SUN_COLORS = ["#5b8def", "#4fc08d", "#e2b33c", "#e06c60", "#9d6bdf", "#56b6c2", "#d19a66", "#c678dd"];

function arcPath(cx: number, cy: number, r0: number, r1: number, a0: number, a1: number): string {
  const rad = (a: number) => (a - 90) * Math.PI / 180;
  const p = (r: number, a: number) => `${cx + r * Math.cos(rad(a))},${cy + r * Math.sin(rad(a))}`;
  const large = a1 - a0 > 180 ? 1 : 0;
  return `M${p(r1, a0)} A${r1} ${r1} 0 ${large} 1 ${p(r1, a1)} L${p(r0, a1)} A${r0} ${r0} 0 ${large} 0 ${p(r0, a0)} Z`;
}

function sunburstSvg(nodes: SunNode[], size = 300): string {
  const cx = size / 2, cy = size / 2;
  const ringW = (size / 2 - 40) / 3;
  let svg = `<svg width="${size}" height="${size}" viewBox="0 0 ${size} ${size}" xmlns="http://www.w3.org/2000/svg">`;
  svg += `<circle cx="${cx}" cy="${cy}" r="${40}" fill="#2a2e33"/>`;
  const emit = (list: SunNode[], a0: number, a1: number, ring: number, hueShift: number): void => {
    if (ring > 3) return;
    const sum = list.reduce((a, n) => a + Math.max(n.size, 0), 0) || 1;
    let a = a0;
    list.forEach((n, i) => {
      const span = (a1 - a0) * (Math.max(n.size, 0) / sum);
      const r0 = 40 + ring * ringW;
      const r1 = r0 + ringW - 2;
      const color = SUN_COLORS[(i + hueShift) % SUN_COLORS.length];
      svg += `<path d="${arcPath(cx, cy, r0, r1, a, a + span)}" fill="${color}" opacity="${0.9 - ring * 0.15}"><title>${esc(n.name)} — ${fmtBytes(n.size)}</title></path>`;
      if (n.children?.length && span > 4) emit(n.children, a, a + span, ring + 1, i + hueShift);
      a += span;
    });
  };
  emit(nodes, 0, 360, 0, 0);
  svg += `</svg>`;
  return svg;
}

function filesPage(): string {
  const snapList = store.plans.length ? store.snapshots : [];
  const snapOpts = snapList.map((s) => `${new Date(s.startTime).toLocaleString()} (${s.id.slice(0, 8)})`);
  const snapSection = store.snapshots.length
    ? `<div class="dd-row" style="gap:8px;align-items:center">
        ${rdDropdown({ id: "viz-snap", options: snapOpts, placeholder: "Pick snapshot…" })}
        ${kit.button({ id: "btn-viz-snap", label: "Visualize", action: "viz:snap" })}
      </div>
      ${store.snapTree.length
        ? `<div class="dd-row" style="gap:12px;align-items:flex-start">
            <div>${sunburstSvg(store.snapTree)}</div>
            <div>${kit.dataTable({ id: "viz-table", cols: ["Name", "Size"], rows: store.snapTree.slice(0, 14).map((n) => [n.name, fmtBytes(n.size)]) })}</div>
          </div>`
        : `<div class="rd-empty">Pick a snapshot and visualize its contents.</div>`}`
    : `<div class="rd-empty">No snapshots yet — run a backup first.</div>`;
  return `${kit.sectionLabel("Backup contents")}
    ${snapSection}
    ${kit.spacer(14)}
    ${kit.sectionLabel("Local disk")}
    <div class="dd-row" style="gap:8px;align-items:center">
      ${kit.textInput({ id: "disk-path", value: store.diskScanPath || "/home", width: 220 })}
      ${kit.button({ id: "btn-disk-scan", label: "Scan", action: "disk:scan" })}
      ${store.diskTree ? `<div class="dd-label">${fmtBytes(store.diskTree.total)}</div>` : ""}
    </div>
    ${store.diskTree ? `<div class="dd-row" style="gap:12px;align-items:flex-start"><div>${sunburstSvg(store.diskTree.roots)}</div>
      <div>${kit.dataTable({ id: "disk-table", cols: ["Path", "Size"], rows: store.diskTree.roots.slice(0, 14).map((n) => [n.name, fmtBytes(n.size)]) })}</div></div>` : `<div class="rd-empty">Scan a folder to see what's eating disk space (backup exclusions applied).</div>`}`;
}

function syncPage(): string {
  const rows = store.syncs.map((s) => [s.name, s.localPath, s.remote,
    s.direction === "twoway" ? "two-way" : (s.remoteIsSource ? "pull ←" : "push →"),
    s.enabled ? "on" : "off"]);
  return `<div class="rd-sectrow">
      ${kit.sectionLabel(store.syncs.length ? `${store.syncs.length} sync${store.syncs.length === 1 ? "" : "s"}` : "Syncs")}
      <div class="rd-spacer"></div>
      <div class="dd-row" style="gap:8px">
        ${kit.button({ id: "btn-run-sync", label: "Run Selected", action: "sync:run", disabled: !store.syncs.length })}
        ${kit.button({ id: "btn-del-sync", label: "Delete Selected", action: "sync:delete", disabled: !store.syncs.length })}
        ${kit.button({ id: "btn-new-sync", label: "New Sync…", kind: "accent", action: "sync:new" })}
      </div>
    </div>
    ${store.syncs.length
      ? kit.dataTable({ id: "sync-table", cols: ["Name", "Local", "Remote", "Mode", "State"], rows })
      : `<div class="rd-empty">No syncs configured — a sync keeps a folder and a remote in step rather than taking snapshots.</div>`}`;
}

function fmtUptime(sec: number | null | undefined): string {
  if (!sec && sec !== 0) return "—";
  const d = Math.floor(sec / 86400), h = Math.floor((sec % 86400) / 3600),
    m = Math.floor((sec % 3600) / 60);
  return d ? `${d}d ${h}h` : h ? `${h}h ${m}m` : `${m}m ${Math.floor(sec % 60)}s`;
}

function pathTail(p: string | null | undefined, keep = 34): string {
  if (!p) return "not found";
  return p.length <= keep ? p : `…${p.slice(-keep)}`;
}

function settingsPage(): string {
  const s = store.status;
  const c = s?.counts;
  return `<div class="rd-setwrap">
    <div class="rd-card rd-setcard">
      <div class="rd-card-t">Daemon</div>
      <div class="rd-setrow"><span>status</span>
        <b class="${store.daemonConnected ? "rd-ok" : "rd-err"}">${store.daemonConnected ? `running · pid ${s?.pid ?? "?"}` : "offline"}</b></div>
      <div class="rd-setrow"><span>version</span><b>${s?.version ?? "—"}</b></div>
      <div class="rd-setrow"><span>uptime</span><b>${fmtUptime(s?.uptimeSec)}</b></div>
      <div class="rd-setrow"><span>socket</span><b>${esc(pathTail(s?.socketPath))}</b></div>
      <div class="rd-setrow"><span>keyring</span><b>${s?.keyring ? "available" : "unavailable — passwords won't persist"}</b></div>
      <div>${kit.button({ id: "btn-reconnect", label: "Reconnect daemon", action: "daemon:reconnect" })}</div>
    </div>
    <div class="rd-card rd-setcard">
      <div class="rd-card-t">Binaries</div>
      <div class="rd-setrow"><span>kopia</span><b>${esc(pathTail(s?.kopiaBin))}</b></div>
      <div class="rd-setrow"><span>rclone</span><b>${esc(pathTail(s?.rcloneBin))}</b></div>
      <div class="rd-card-m">Snapshots run through kopia; remotes through rclone. Bundled copies live under ~/.local/share/redoubt/bin — drop newer builds there to upgrade.</div>
    </div>
    <div class="rd-card rd-setcard">
      <div class="rd-card-t">Data</div>
      <div class="rd-setrow"><span>backup jobs</span><b>${c?.plans ?? 0}</b></div>
      <div class="rd-setrow"><span>repositories</span><b>${c?.repositories ?? 0}</b></div>
      <div class="rd-setrow"><span>targets</span><b>${c?.targets ?? 0}</b></div>
      <div class="rd-setrow"><span>syncs</span><b>${c?.syncs ?? 0}</b></div>
      <div class="rd-card-m">Config: ~/.config/redoubt · Data: ~/.local/share/redoubt</div>
    </div>
  </div>`;
}

export function pageInnerHtml(page: PageId): string {
  switch (page) {
    case "overview": return overviewPage();
    case "plans": return plansPage();
    case "targets": return targetsPage();
    case "snapshots": return snapshotsPage();
    case "files": return filesPage();
    case "sync": return syncPage();
    case "settings": return settingsPage();
  }
}

export function shellHtml(): string {
  const runningJobs = store.jobs.filter((j) => j.state === "running" || j.state === "queued");
  const job = runningJobs[0];
  const more = runningJobs.length > 1 ? ` +${runningJobs.length - 1}` : "";
  const jobChip = job
    ? `<div class="rd-jobchip" title="${esc(job.message || job.kind)}">
        ${kit.spinner({ size: 12 })}
        <div class="rd-jobchip-txt">${esc(jobLabel(job))}${more}</div>
        ${job.progress > 0 ? `<div class="rd-jobchip-bar">${kit.progressBar({ value: job.progress * 100 })}</div>` : ""}
      </div>`
    : "";
  const shell = `<div class="rd-shell">
    ${sidebarHtml()}
    <div class="rd-main">
      <div class="rd-topbar">
        <div class="rd-title">${esc(PAGE_TITLES[store.page])}</div>
        <div class="rd-sub">${esc(PAGE_SUBS[store.page])}</div>
        <div class="rd-spacer"></div>
        ${jobChip}
        <div class="rd-topstat">${new Date().toLocaleDateString(undefined, { weekday: "short" })} ${new Date().toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })}</div>
      </div>
      <div class="dd-scroll rd-content" id="rd-page" data-kit="scroll" data-id="rd-page">${pageInnerHtml(store.page)}</div>
    </div>
  </div>`;
  // Focus trap: while a modal is open the shell behind it must not be
  // tabbable — demote its custom tabindex controls.
  const guarded = store.modal ? shell.replaceAll('tabindex="0"', 'tabindex="-1"') : shell;
  return `${guarded}${modalHtml()}${popoverHtml()}${kit.toastStack(store.toasts)}`;
}

function jobLabel(j: { kind: string; planId?: string; message: string }): string {
  if (j.kind === "backup") {
    const plan = store.plans.find((p) => p.id === j.planId);
    if (plan) return `Backing up ${plan.name}…`;
    return "Backing up…";
  }
  return j.message || `${j.kind}…`;
}

/** Password field — Blitz has no type=password masking, so the app masks:
 *  the input only ever displays "•"×len (or the real text when the eye
 *  toggle is on); the real value lives in store.pwReal. Registration in
 *  pwFields happens here so onChange can recognize masked fields. */
function pwInput(id: string, label: string): string {
  store.pwFields.add(id);
  const shown = store.pwShown[id] === true;
  const display = shown ? (store.pwReal[id] ?? "") : "•".repeat((store.pwReal[id] ?? "").length);
  return `<div class="dd-field"><div class="dd-lbl">${esc(label)}</div>` +
    `<div class="rd-pwrow">` +
    `<input class="dd-input" id="${id}" data-kit="input" data-id="${id}" type="text" value="${esc(display)}" style="width:246px">` +
    `<div class="dd-btn rd-pweye" data-action="kit:press" data-verb="pw:toggle" data-id="${esc(id)}" tabindex="0">${shown ? "hide" : "show"}</div>` +
    `</div></div>`;
}

/** Sentinel appended to remote pickers — choosing it expands the remote
 *  form inline so a remote can be created without leaving the modal. */
const ADD_REMOTE_OPTION = "+ New remote…";

/** Remote-create fields — shared by the standalone Add Remote modal and the
 *  inline remote section inside the repo/sync modals. `forRclone` drops the
 *  synthetic local-folder type (folder targets aren't rclone remotes). */
function remoteFormHtml(forRclone = false): string {
  const types = remoteTypeOptions(!forRclone);
  const tIdx = Number(store.form["remote-type-i"] ?? 0);
  const sel = types[tIdx];
  const fields = sel ? sel.params
    // The 2FA field only appears once the backend demands it — asking
    // up-front confuses users without 2FA enabled.
    .filter((p) => p.key !== "2fa" || store.need2fa)
    .map((p) => {
      const lbl = p.key === "2fa" && store.need2fa
        ? "Two-factor code (required — enter the current 6-digit code)"
        : p.label + (p.optional ? " (optional)" : "");
      return p.secret
        ? pwInput(`rp-${p.key}`, lbl)
        : kit.textInput({ id: `rp-${p.key}`, label: lbl, value: store.form[`rp-${p.key}`] ?? "", width: 280 });
    }).join("") : "";
  const browseRow = sel?.type === "local"
    ? `<div class="dd-row">${kit.button({ id: "rp-browse", label: "Browse…", action: "rp:browse" })}</div>`
    : "";
  const oauthBlock = sel?.oauth
    ? `<div class="dd-row" style="gap:8px;align-items:center">
        ${kit.button({ id: "btn-authorize", label: store.authState?.state === "waiting" ? "Waiting for browser auth…" : "Authorize in browser", action: "target:authorize", disabled: store.authState?.state === "waiting" })}
        ${store.authState?.state === "done" ? kit.badge({ label: "authorized", kind: "good" }) : ""}
      </div>
      <div class="dd-label" style="font-size:10px">rclone opens your browser; complete the sign-in, then finish below.</div>`
    : "";
  return kit.textInput({ id: "remote-name", label: "Remote name", value: store.form["remote-name"] ?? "" }) +
    `<div class="dd-field"><div class="dd-lbl">Type</div>` +
    rdDropdown({ id: "remote-type", options: types.map((t) => t.label), selected: tIdx }) + `</div>` +
    fields + browseRow + oauthBlock;
}

/** Remote picker + optional inline create form. `ddId`/`idxKey` scope the
 *  widget state per modal (repo vs sync). */
function remotePickerHtml(ddId: string, idxKey: string): string {
  const remoteNames = store.targets.filter((t) => t.kind === "rclone").map((t) => t.name);
  const rIdx = Number(store.form[idxKey] ?? 0);
  const makingRemote = remoteNames.length === 0 || rIdx >= remoteNames.length;
  const picker = remoteNames.length
    ? `<div class="dd-field"><div class="dd-lbl">Remote</div>` +
      rdDropdown({ id: ddId, options: [...remoteNames, ADD_REMOTE_OPTION], selected: Math.min(rIdx, remoteNames.length), placeholder: "pick remote" }) + `</div>`
    : `<div class="dd-label" style="font-size:11px">No remotes configured — create one:</div>`;
  const inline = makingRemote
    ? `<div style="border:1px solid var(--dd-line);border-radius:6px;padding:6px 10px;margin:2px 0 8px">${remoteFormHtml(true)}</div>`
    : "";
  return picker + inline;
}

/** Wrap tall modal bodies so they scroll inside the fixed-height dialog. */
function modalBody(html: string): string {
  return `<div style="height:min(600px,calc(100vh - 260px));overflow-y:auto;padding-right:4px">${html}</div>`;
}

function modalHtml(): string {
  const err = store.formError ? kit.fieldError(store.formError) : "";
  const foot = `${store.busy && (store.busyLabel || store.remoteProgress)
      ? `<div class="dd-row" style="gap:8px;align-items:center;margin-top:8px">${kit.spinner({ size: 12 })}<div class="dd-label" style="font-size:11px">${esc(store.busyLabel || store.remoteProgress)}</div></div>`
      : ""}
    <div class="dd-row" style="gap:8px;justify-content:flex-end;margin-top:12px">
    ${kit.button({ id: "modal-cancel", label: "Cancel", action: "modal:cancel" })}
    ${kit.button({ id: "modal-ok", label: store.busy ? "Working…" : "OK", kind: "accent", action: "modal:ok", disabled: store.busy })}
  </div>`;
  switch (store.modal) {
    case "new-repo": {
      const prov = store.form["repo-prov"] ?? "filesystem";
      const locFields = prov === "filesystem"
        ? kit.textInput({ id: "repo-path", label: "Folder (local dir or USB path)", value: store.form["repo-path"] ?? "", width: 280 }) +
          `<div class="dd-row">${kit.button({ id: "repo-browse", label: "Browse…", action: "repo:browse" })}</div>`
        : remotePickerHtml("repo-remote", "repo-remote-i") +
          kit.textInput({ id: "repo-rpath", label: "Path on remote", value: store.form["repo-rpath"] ?? "redoubt", width: 280 });
      return kit.modal({ id: "modal", title: "New Repository", open: true, html: modalBody(
        kit.textInput({ id: "repo-name", label: "Name", value: store.form["repo-name"] ?? "" }) +
        `<div class="dd-field"><div class="dd-lbl">Location</div>` +
        rdDropdown({ id: "repo-prov", options: ["filesystem", "rclone"], selected: prov === "rclone" ? 1 : 0 }) + `</div>` +
        locFields +
        pwInput("repo-pw", "Encryption passphrase") +
        pwInput("repo-pw2", "Confirm passphrase") + err) + foot });
    }
    case "new-remote":
      return kit.modal({ id: "modal", title: "Add Remote", open: true, html: modalBody(remoteFormHtml() + err) + foot });
    case "new-plan": {
      const editing = store.editingPlanId !== null;
      const exChips = store.planExcludes.map((x) =>
        `<div class="rd-chip" data-action="kit:press" data-verb="plan:exrm" data-path="${esc(x)}" title="remove">${esc(x)} <b>×</b></div>`).join("");
      const scanRows = store.planScan
        ? store.planScan.roots.slice(0, 10).map((n) => {
            const excluded = store.planExcludes.some((x) => x === n.name || x === `${n.name}/**`);
            return `<div class="dd-opt" data-action="kit:press" data-verb="plan:extoggle" data-path="${esc(n.name)}" data-on="${excluded}" tabindex="0">
              <div class="dd-box">${excluded ? "✕" : ""}</div>
              <div class="dd-lbl" style="flex:1">${esc(n.name)}/</div>
              <div class="dd-lbl" style="font-family:var(--rd-mono)">${fmtBytes(n.size)}</div></div>`;
          }).join("")
        : "";
      return kit.modal({ id: "modal", title: editing ? "Edit Backup Job" : "New Backup Job", open: true, html: modalBody(
        kit.textInput({ id: "plan-name", label: "Name", value: store.form["plan-name"] ?? "" }) +
        kit.textInput({ id: "plan-src", label: "Source folder", value: store.form["plan-src"] ?? "", width: 280 }) +
        `<div class="dd-row">${kit.button({ id: "src-browse", label: "Browse…", action: "src:browse" })}</div>` +
        `<div class="dd-field"><div class="dd-lbl">Repository</div>` +
        rdDropdown({ id: "plan-repo", options: store.repositories.map((r) => r.name), selected: Number(store.form["plan-repo-i"] ?? 0) }) + `</div>` +
        `<div class="dd-field"><div class="dd-lbl">Schedule</div>` +
        rdDropdown({ id: "plan-sched", options: ["manual", "hourly", "daily", "every N minutes"], selected: Number(store.form["plan-sched-i"] ?? 0) }) + `</div>` +
        kit.numberField({ id: "plan-sched-min", label: "Run every N minutes (when 'every N' selected)", value: store.form["plan-sched-min"] ?? "60", min: 5, max: 10080 }) +
        kit.numberField({ id: "plan-min", label: "Keep at least N snapshots", value: store.form["plan-min"] ?? "3", min: 1, max: 100 }) +
        kit.numberField({ id: "plan-maxage", label: "Delete snapshots older than (days, 0 = keep)", value: store.form["plan-maxage"] ?? "0", min: 0, max: 36500 }) +
        `<div class="dd-field"><div class="dd-lbl">Folder exclusions</div>` +
        (exChips ? `<div class="rd-chiprow">${exChips}</div>` : "") +
        `<div class="dd-row" style="gap:8px;align-items:center">` +
        kit.textInput({ id: "plan-exadd", placeholder: "path or pattern, e.g. node_modules/**", value: store.form["plan-exadd"] ?? "", width: 210 }) +
        kit.button({ id: "plan-exaddbtn", label: "Exclude", action: "plan:exadd", disabled: !store.form["plan-exadd"] }) +
        `</div>` +
        `<div class="dd-row" style="gap:8px;align-items:center">` +
        kit.button({ id: "plan-scan", label: store.busy ? "Scanning…" : "Scan folder sizes…", action: "plan:scan", disabled: !store.form["plan-src"] }) +
        (store.planScan ? `<div class="dd-label" style="font-size:11px">${fmtBytes(store.planScan.total)} — click a folder to exclude it</div>` : "") +
        `</div>` +
        (store.planScan
          ? `<div class="dd-row" style="gap:14px;align-items:flex-start;margin-top:6px">
              <div>${sunburstSvg(store.planScan.roots, 190)}</div>
              <div style="flex:1">${scanRows}</div></div>`
          : "") +
        `</div>` + err) + foot });
    }
    case "confirm":
      return kit.modal({ id: "modal", title: store.modalPayload.title ?? "Are you sure?", open: true, html:
        `<div class="dd-label">${esc(store.modalPayload.body ?? "")}</div>` + err + foot });
    case "restore": {
      const snapId = store.modalPayload.snapshotId ?? "";
      return kit.modal({ id: "modal", title: "Restore Snapshot", open: true, html:
        kit.kvTable([["Snapshot", snapId.slice(0, 12)], ["Source", store.modalPayload.source ?? ""]]) +
        kit.textInput({ id: "restore-dir", label: "Restore into folder", value: store.form["restore-dir"] ?? "", width: 280 }) +
        `<div class="dd-row">${kit.button({ id: "restore-browse", label: "Browse…", action: "restore:browse" })}</div>` + err + foot });
    }
    case "unlock-repo":
      return kit.modal({ id: "modal", title: `Unlock “${store.modalPayload.name ?? ""}”`, open: true, html:
        pwInput("unlock-pw", "Passphrase") + err + foot });
    case "new-sync": {
      const dir = store.form["sync-dir"] ?? "oneway";
      return kit.modal({ id: "modal", title: "New Sync", open: true, html: modalBody(
        kit.textInput({ id: "sync-name", label: "Name", value: store.form["sync-name"] ?? "" }) +
        kit.textInput({ id: "sync-local", label: "Local folder", value: store.form["sync-local"] ?? "", width: 280 }) +
        `<div class="dd-row">${kit.button({ id: "sync-browse", label: "Browse…", action: "sync:browse" })}</div>` +
        remotePickerHtml("sync-remote", "sync-remote-i") +
        kit.textInput({ id: "sync-rpath", label: "Path on remote", value: store.form["sync-rpath"] ?? "sync", width: 280 }) +
        `<div class="dd-field"><div class="dd-lbl">Mode</div>` +
        rdDropdown({ id: "sync-dir", options: ["one-way (mirror)", "two-way (bisync)"], selected: dir === "twoway" ? 1 : 0 }) + `</div>` +
        (dir !== "twoway"
          ? `<div class="dd-field"><div class="dd-lbl">Direction</div>` +
            rdDropdown({ id: "sync-to", options: ["local → remote (push)", "remote → local (pull)"], selected: Number(store.form["sync-to-i"] ?? 0) }) + `</div>`
          : "") + err) + foot });
    }
    case "recovery": {
      const key = store.form["recovery-key"];
      return kit.modal({ id: "modal", title: "Recovery Key", open: true, html:
        key
          ? `<div class="dd-field"><div class="dd-lbl">Save this recovery key — it is shown ONCE.</div>
             <div class="dd-label" style="font-size:11px">A hybrid X25519 + ML-KEM-768 recipient slot was added to the keybox. Anyone with this key can unlock the repository without the passphrase.</div>
             <pre class="dd-input" style="white-space:pre-wrap;word-break:break-all;user-select:all;max-height:140px;overflow:auto">${esc(key)}</pre></div>` + err + foot
          : `<div class="dd-field"><div class="dd-lbl">Repository</div>` +
            rdDropdown({ id: "rec-repo", options: store.repositories.map((r) => r.name), selected: Number(store.form["rec-repo-i"] ?? 0) }) + `</div>` +
            kit.textInput({ id: "rec-label", label: "Label (e.g. 'safety deposit')", value: store.form["rec-label"] ?? "recovery" }) +
            `<div class="dd-label" style="font-size:11px">Generates a post-quantum recovery slot and shows the key once.</div>` + err + foot });
    }
    case "browse": {
      const crumbs = store.browseStack.map((b) => b.name).join(" / ") || "/";
      const rows = store.browseItems.map((e) => [
        e.isDir ? `${e.name}/` : e.name,
        fmtBytes(e.size),
        e.isDir ? "dir" : "file",
      ]);
      return kit.modal({ id: "modal", title: `Browse — ${crumbs}`, open: true, html:
        `<div class="dd-row" style="gap:8px;margin-bottom:8px">
          ${kit.button({ id: "browse-up", label: "↑ Up", action: "browse:up", disabled: !store.browseStack.length })}
          ${kit.button({ id: "browse-enter", label: "Open dir", action: "browse:enter" })}
          ${kit.button({ id: "browse-restore", label: "Restore selected…", action: "browse:restore" })}
        </div>` +
        (rows.length
          ? kit.dataTable({ id: "browse-table", cols: ["Name", "Size", "Type"], rows })
          : `<div class="rd-empty">${store.busy ? "loading…" : "empty"}</div>`) + err + foot });
    }
    default:
      return "";
  }
}

