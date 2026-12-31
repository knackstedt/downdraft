// ============================================================================
// accessibility-bridge.ts — window-level composition for html-ui AccessKit
// trees.
//
// Each OSR document produces an independent AccessKit TreeUpdate. This bridge
// owns the cross-platform boundary: it assigns each document a stable subtree
// TreeId, grafts all mounted panel subtrees into one synthetic Window root,
// forwards updates to a platform adapter, and routes ActionRequests back to
// the panel that owns the target subtree.
//
// The bridge is deliberately runtime/platform agnostic. Linux AT-SPI,
// Windows UIA, and macOS NSAccessibility share this adapter surface;
// tests can substitute a recording adapter without platform FFI.
// ============================================================================

import type { AccessKitNodeJson, AccessKitTreeUpdateJson } from "@downdraft/engine/libraries/blitz-ui/native-osr-ffi";

export const ACCESSIBILITY_ROOT_NODE_ID = (1 << 53) - 1; // 2^53-1 — JSON safe
export const ACCESSIBILITY_ROOT_TREE_ID = "00000000-0000-0000-0000-000000000000";

export interface AccessibilityGeometry {
  /** Panel origin in physical window px. */
  x: number;
  y: number;
  /** Viewport size in document CSS px. */
  width: number;
  height: number;
  /** Physical window px per document CSS px. */
  scale: number;
  /** Document-space scroll window origin in CSS px (srcRect-backed panels). */
  scrollX: number;
  scrollY: number;
  /** Paint/accessibility ordering key — html-ui's panel z. */
  z: number;
}

export interface AccessibilityAction {
  action: string;
  targetTree: string;
  targetNode: number;
  data?: unknown;
}

export type AccessibilityActionHandler = (action: AccessibilityAction) => void;

/** Platform adapter boundary. Implementations may ignore focus/bounds when
 *  the platform backend does not need them (AT-SPI mostly does not). */
export interface AccessibilityAdapter {
  readonly backend: string;
  /** Apply one serialized-shape TreeUpdate. False means retry later. */
  update(update: AccessKitTreeUpdateJson): boolean;
  setWindowFocus?(focused: boolean): void;
  setWindowBounds?(outer: { x0: number; y0: number; x1: number; y1: number }, inner: { x0: number; y0: number; x1: number; y1: number }): void;
  /** Drain backend events (activation, deactivation, action requests). */
  pollEvents?(): unknown[];
  destroy?(): void;
}

interface SourceState {
  id: string;
  treeId: string;
  graftId: number;
  seq: number;
  update: AccessKitTreeUpdateJson | null;
  generation: number;
  sentGeneration: number;
  geometry: AccessibilityGeometry;
  focused: boolean;
  onAction: AccessibilityActionHandler | null;
}

function makeNode(role: string, properties: Record<string, unknown> = {}): AccessKitNodeJson {
  return { role, actions: 0, childActions: 0, flags: 0, properties };
}

/** Deterministic v4-shaped UUID from a stable panel id. This is not random —
 *  it only needs to be collision-resistant inside one window tree, and a
 *  stable id lets a same-id remount replace its subtree cleanly. */
export function accessibilityTreeIdForSource(sourceId: string): string {
  // FNV-1a 64-bit, twice with different seeds, formatted as 16 UUID bytes.
  const bytes = new Uint8Array(16);
  const seeds = [0xcbf29ce484222325n, 0x9e3779b97f4a7c15n];
  seeds.forEach((seed, half) => {
    let h = seed;
    for (let i = 0; i < sourceId.length; i++) {
      h ^= BigInt(sourceId.charCodeAt(i));
      h = BigInt.asUintN(64, h * 0x100000001b3n);
    }
    for (let i = 0; i < 8; i++) bytes[half * 8 + i] = Number((h >> BigInt((7 - i) * 8)) & 0xffn);
  });
  bytes[6] = (bytes[6] & 0x0f) | 0x40; // version 4 shape
  bytes[8] = (bytes[8] & 0x3f) | 0x80; // RFC variant
  const hex = [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function cloneNode(node: AccessKitNodeJson): AccessKitNodeJson {
  return { ...node, properties: { ...node.properties } };
}

/** Rewrite a document-local snapshot as a graftable subtree. Blitz's direct-
 *  document root is a Window; inside the window-level tree it is a Document. */
function prepareSubtree(update: AccessKitTreeUpdateJson, treeId: string, geometry: AccessibilityGeometry): AccessKitTreeUpdateJson {
  const root = update.tree?.root ?? ACCESSIBILITY_ROOT_NODE_ID;
  const nodes = update.nodes.map((entry) => {
    const id = Number(entry[0]);
    const src = entry[1];
    if (id !== root) return [id, src] as [number, AccessKitNodeJson];
    const node = cloneNode(src);
    if (node.role === "window") node.role = "document";
    // The document root tracks the panel viewport rather than any stale or
    // absent layout box, so hit-testing and bounds exposure have a sane
    // document extent even across resize-only updates.
    node.properties.bounds = { x0: 0, y0: 0, x1: geometry.width, y1: geometry.height };
    return [id, node] as [number, AccessKitNodeJson];
  });
  return {
    nodes,
    tree: update.tree ? { root } : null,
    treeId,
    focus: update.focus,
  };
}

export class AccessibilityBridge {
  private sources = new Map<string, SourceState>();
  private nextSeq = 1;
  private nextGraftId = 1;
  private rootDirty = true;
  private rootFocusPublished = 0;
  /** Extra full-tree republishes after activation. AccessKit Unix moves the
   *  adapter into Pending on the zbus thread immediately after our activation
   *  callback returns; because the callback can only queue an event across the
   *  FFI boundary, the first JS response is inherently racy. Repeating the
   *  initial publication on the next two poll ticks makes that race harmless
   *  without serializing document trees continuously. The event tick itself
   *  consumes one count without a duplicate flush, hence the count of three. */
  private activationRepublishTicks = 0;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private destroyed = false;
  /** Last observed activation state. Undefined means unknown/no event yet. */
  active: boolean | undefined;

  constructor(
    private adapter: AccessibilityAdapter,
    opts?: { autoPoll?: boolean; pollMs?: number; onActiveChange?: (active: boolean) => void },
  ) {
    this.onActiveChange = opts?.onActiveChange;
    if (opts?.autoPoll !== false) {
      this.pollTimer = setInterval(() => this.poll(), Math.max(16, opts?.pollMs ?? 50));
      (this.pollTimer as unknown as { unref?: () => void }).unref?.();
    }
  }

  private onActiveChange?: (active: boolean) => void;

  get backend(): string { return this.adapter.backend; }
  get sourceCount(): number { return this.sources.size; }

  treeIdFor(id: string): string {
    return this.sources.get(id)?.treeId ?? accessibilityTreeIdForSource(id);
  }

  /** Install or replace a panel's full document snapshot. */
  setSource(
    id: string,
    update: AccessKitTreeUpdateJson,
    geometry: AccessibilityGeometry,
    onAction?: AccessibilityActionHandler,
  ): void {
    let s = this.sources.get(id);
    if (!s) {
      s = {
        id,
        treeId: accessibilityTreeIdForSource(id),
        graftId: this.nextGraftId++,
        seq: this.nextSeq++,
        update: null,
        generation: 0,
        sentGeneration: 0,
        geometry: { ...geometry },
        focused: false,
        onAction: onAction ?? null,
      };
      this.sources.set(id, s);
      this.rootDirty = true;
    } else {
      const geomChanged = JSON.stringify(s.geometry) !== JSON.stringify(geometry);
      s.geometry = { ...geometry };
      if (geomChanged) this.rootDirty = true;
      if (onAction) s.onAction = onAction;
    }
    s.update = prepareSubtree(update, s.treeId, s.geometry);
    s.generation++;
    this.flush();
  }

  updateGeometry(id: string, geometry: AccessibilityGeometry): void {
    const s = this.sources.get(id);
    if (!s) return;
    const cur = JSON.stringify(s.geometry);
    const next = JSON.stringify(geometry);
    if (cur === next) return;
    const viewportChanged = s.geometry.width !== geometry.width || s.geometry.height !== geometry.height;
    s.geometry = { ...geometry };
    // The graft transform is the geometry carrier; ordinary moves/scrolls do
    // not require expensive full-subtree republishing. A viewport resize does
    // change the synthetic document root's bounds, so rewrite just that root
    // in the already-prepared snapshot and republish the subtree once.
    if (viewportChanged && s.update) {
      s.update = prepareSubtree(s.update, s.treeId, s.geometry);
      s.generation++;
    }
    this.rootDirty = true;
    this.flush();
  }

  removeSource(id: string): void {
    if (!this.sources.delete(id)) return;
    this.rootDirty = true;
    this.flush();
  }

  /** Mark whether this panel owns keyboard focus while the window is focused. */
  setSourceFocus(id: string, focused: boolean): void {
    const s = this.sources.get(id);
    if (!s || s.focused === focused) return;
    s.focused = focused;
    this.rootDirty = true;
    this.flush();
  }

  clearFocusExcept(id?: string): void {
    let changed = false;
    this.sources.forEach((s) => {
      const focused = id !== undefined && s.id === id;
      if (s.focused !== focused) { s.focused = focused; changed = true; }
    });
    if (changed) {
      this.rootDirty = true;
      this.flush();
    }
  }

  setWindowFocus(focused: boolean): void {
    try { this.adapter.setWindowFocus?.(focused); } catch { /* adapter best-effort */ }
  }

  setWindowBounds(outer: { x0: number; y0: number; x1: number; y1: number }, inner: { x0: number; y0: number; x1: number; y1: number }): void {
    try { this.adapter.setWindowBounds?.(outer, inner); } catch { /* adapter best-effort */ }
  }

  private sortedSources(): SourceState[] {
    return [...this.sources.values()].sort((a, b) =>
      (a.geometry.z - b.geometry.z) || (a.seq - b.seq));
  }

  private rootUpdate(): AccessKitTreeUpdateJson {
    const sources = this.sortedSources();
    const nodes: [number, AccessKitNodeJson][] = [];
    const children: number[] = [];
    const focused = sources.find((s) => s.focused);
    // A graft cannot be focused before its subtree exists in the consumer:
    // accesskit_consumer evaluates focus through the graft chain even while
    // processing the transition. The first root snapshot therefore focuses
    // the window; flush() sends the subtree, then publishes a follow-up root
    // focus update once the graft chain is valid.
    const focusReady = focused !== undefined && focused.sentGeneration > 0;
    sources.forEach((s) => {
      children.push(s.graftId);
      const scale = s.geometry.scale > 0 ? s.geometry.scale : 1;
      const tx = s.geometry.x - s.geometry.scrollX * scale;
      const ty = s.geometry.y - s.geometry.scrollY * scale;
      nodes.push([s.graftId, makeNode("genericContainer", {
        treeId: s.treeId,
        // AccessKit Affine serde shape — [a,b,c,d,e,f]. Document CSS px are
        // scaled and translated into physical window coordinates here.
        transform: [scale, 0, 0, scale, tx, ty],
        bounds: { x0: 0, y0: 0, x1: s.geometry.width, y1: s.geometry.height },
      })]);
    });
    nodes.unshift([0, makeNode("window", { children })]);
    return {
      nodes,
      tree: { root: 0 },
      treeId: ACCESSIBILITY_ROOT_TREE_ID,
      focus: focusReady ? focused.graftId : 0,
    };
  }

  /** Push pending root/subtree snapshots. Ordering matters: AccessKit
   *  consumers require a graft node before the first update for its subtree. */
  flush(): void {
    if (this.destroyed) return;
    if (this.rootDirty) {
      const root = this.rootUpdate();
      if (!this.send(root)) return;
      this.rootFocusPublished = root.focus;
      this.rootDirty = false;
      // Re-sending a graft node with the same treeId preserves the existing
      // subtree in accesskit_consumer, so ordinary panel moves/focus changes
      // do not require expensive full-subtree republishing. Activation is the
      // exception and explicitly resets sentGeneration in handleAdapterEvent.
    }
    this.sortedSources().forEach((s) => {
      if (!s.update || s.sentGeneration === s.generation) return;
      if (this.send(s.update)) s.sentGeneration = s.generation;
    });
    const focused = this.sortedSources().find((s) => s.focused);
    if (!this.rootDirty && focused && focused.sentGeneration > 0 && this.rootFocusPublished !== focused.graftId) {
      // The root snapshot that introduced this graft necessarily focused the
      // window (see rootUpdate). Now that the subtree exists, catch focus up.
      // flush() is depth-bounded: the follow-up root has focusReady=true.
      this.rootDirty = true;
      this.flush();
    }
  }

  private send(update: AccessKitTreeUpdateJson): boolean {
    try {
      return this.adapter.update(update) !== false;
    } catch {
      return false;
    }
  }

  /** Drain adapter events. Public for tests and for hosts that prefer their
   *  own scheduler; the constructor's default interval normally calls it. */
  poll(): void {
    if (this.destroyed) return;
    let events: unknown[] = [];
    try { events = this.adapter.pollEvents?.() ?? []; } catch { events = []; }
    events.forEach((raw) => this.handleAdapterEvent(raw));
    if (this.activationRepublishTicks > 0) {
      this.activationRepublishTicks--;
      this.republishAll();
    }
    this.flush();
  }

  private setActive(active: boolean): void {
    if (this.active === active) return;
    this.active = active;
    try { this.onActiveChange?.(active); } catch { /* observer best-effort */ }
  }

  private republishAll(): void {
    this.rootDirty = true;
    this.sources.forEach((s) => { s.sentGeneration = 0; });
  }

  private handleAdapterEvent(raw: unknown): void {
    if (!raw || typeof raw !== "object") return;
    const ev = raw as Record<string, unknown>;
    if (ev.type === "initialTreeRequested") {
      this.setActive(true);
      this.republishAll();
      this.activationRepublishTicks = 3;
      return;
    }
    if (ev.type === "accessibilityDeactivated") {
      this.setActive(false);
      this.activationRepublishTicks = 0;
      return;
    }
    if (ev.type !== "action") return;
    const targetTree = typeof ev.targetTree === "string" ? ev.targetTree : "";
    const targetNode = Number(ev.targetNode);
    const action = typeof ev.action === "string" ? ev.action : "";
    if (!targetTree || !action || !Number.isFinite(targetNode)) return;
    const source = [...this.sources.values()].find((s) => s.treeId === targetTree);
    if (!source?.onAction) return;
    try {
      source.onAction({ action, targetTree, targetNode, data: ev.data });
    } catch {
      // Panel action handlers are app code — never let one fault kill AT.
    }
  }

  dispose(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.pollTimer = null;
    this.sources.clear();
    // The adapter is owned by the native host, not by this bridge — do not
    // destroy it here. HMR can rebuild html-ui while the platform adapter lives.
  }
}
