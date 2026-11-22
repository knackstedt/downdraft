// ============================================================================
// store.ts — UI-side mirror of daemon state + view state. Refreshes through
// daemon RPCs and daemon push events; pages re-render on notify().
// ============================================================================

import type { DaemonStatus, JobInfo, Plan, Repository, SnapshotInfo, SyncJob, Target } from "./protocol";

export type ModalKind = "new-repo" | "new-plan" | "restore" | "unlock-repo" | "new-remote" | "browse" | "new-sync" | "recovery" | "confirm";

/** Synthetic "local folder" target type appended to the daemon's list —
 * submits through target.addLocal rather than rclone config create. */
export const LOCAL_REMOTE_TYPE: RemoteTypeDef = {
  type: "local", label: "Local folder / USB drive", oauth: false,
  params: [{ key: "path", label: "Folder path", secret: false }],
};

/** Daemon remote types + the synthetic local-folder target. Local-folder
 *  targets are named paths, not rclone.conf remotes — exclude them where the
 *  result must be usable as an rclone remote (repo/sync remote pickers). */
export function remoteTypeOptions(includeLocal = true): RemoteTypeDef[] {
  return includeLocal ? [...store.remoteTypes, LOCAL_REMOTE_TYPE] : store.remoteTypes;
}

export interface SunNode {
  name: string;
  path: string;
  size: number;
  objectId?: string;
  isDir?: boolean;
  children?: SunNode[];
}

export interface RemoteTypeDef {
  type: string;
  label: string;
  oauth: boolean;
  params: { key: string; label: string; secret: boolean; optional?: boolean }[];
}

export type PageId = "overview" | "plans" | "targets" | "snapshots" | "files" | "sync" | "settings";

export const PAGES: { id: PageId; title: string }[] = [
  { id: "overview", title: "Overview" },
  { id: "plans", title: "Backup Jobs" },
  { id: "targets", title: "Targets" },
  { id: "snapshots", title: "Snapshots" },
  { id: "files", title: "Files" },
  { id: "sync", title: "Sync" },
  { id: "settings", title: "Settings" },
];

type Listener = () => void;

class UiStore {
  page: PageId = "overview";
  daemonConnected = false;
  status: DaemonStatus | null = null;
  plans: Plan[] = [];
  repositories: Repository[] = [];
  targets: Target[] = [];
  syncs: SyncJob[] = [];
  jobs: JobInfo[] = [];
  lastError: string | null = null;

  /** Snapshots for the plan selected on the Snapshots page. */
  snapshots: SnapshotInfo[] = [];
  snapshotsPlanId: string | null = null;
  snapshotsLoading = false;
  selectedSnapIdx = 0;

  /** Modal + form state: which dialog is open, and the current field values
   *  (kit input onChange writes here; submit handlers read it). */
  modal: ModalKind | null = null;
  modalPayload: Record<string, string> = {};
  form: Record<string, string> = {};
  formError: string | null = null;
  busy = false;
  /** What the busy spinner is doing — shown under modal footers so slow
   *  remote/auth operations don't look frozen. */
  busyLabel = "";

  /** Masked password fields: ids registered at render time, real values
   *  keyed by id (the input itself only ever displays bullets). pwShown[id]
   *  reveals the real text via the eye toggle. */
  pwFields = new Set<string>();
  pwReal: Record<string, string> = {};
  pwShown: Record<string, boolean> = {};

  /** Live status during remote creation (remote.progress events). */
  remoteProgress = "";
  /** rclone signalled 2FA — remote form shows the code prompt. */
  need2fa = false;

  /** Plans page: selected row + plan being edited (null = creating). */
  selectedPlanIdx = 0;
  editingPlanId: string | null = null;
  /** Plan-modal folder scan + chosen exclusions (sunburst-fed). */
  planScan: { total: number; roots: SunNode[] } | null = null;
  planExcludes: string[] = [];
  /** Confirm modal: verb to dispatch on OK. */
  confirmVerb = "";

  /** Transient toast messages — rendered inside the shell so they ride the
   *  same render path (a sibling node never painted reliably). */
  toasts: { id: string; kind?: "good" | "warn" | "bad" | "info"; message: string }[] = [];

  /** Add-remote wizard: type catalog + OAuth progress. */
  remoteTypes: RemoteTypeDef[] = [];
  authState: { flowId: number; state: "waiting" | "done"; token?: string } | null = null;
  /** Cached per-remote free-space readouts from target.about. */
  about: Record<string, { total?: number; used?: number; free?: number } | "error"> = {};

  /** Files page: sunburst trees (snapshot catalog / local disk scan). */
  snapTree: SunNode[] = [];
  snapTreeLabel = "";
  diskTree: { total: number; roots: SunNode[] } | null = null;
  diskScanPath = "";
  /** Browse modal state: objectId stack + current listing. */
  browseStack: { objectId: string; name: string }[] = [];
  browseItems: { name: string; path: string; objectId: string; size: number; isDir: boolean }[] = [];
  browseRepoId = "";
  mounts: Record<string, string> = {};
  selectedBrowseIdx = 0;
  selectedSyncIdx = 0;
  selectedTargetIdx = 0;
  /** Open dropdown popover — rendered as an end-of-document layer (DOM order
   *  is the only reliable stacking in this Blitz rev). */
  pop: { id: string; x: number; y: number; w: number; items: string[]; selected?: number } | null = null;

  /** Latest daemon storage warning (storage.warning event), shown as a banner. */
  storageWarn: string | null = null;
  /** Repository ids whose password revalidation is due (password.due events). */
  passwordDue: string[] = [];

  private listeners: Listener[] = [];

  subscribe(cb: Listener): () => void {
    this.listeners.push(cb);
    return () => { this.listeners = this.listeners.filter((l) => l !== cb); };
  }

  notify(): void {
    this.listeners.forEach((cb) => cb());
  }
}

export const store = new UiStore();
