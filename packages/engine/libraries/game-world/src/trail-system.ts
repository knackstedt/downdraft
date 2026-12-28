// ============================================================================
// TrailSystem — sim-side powder/liquid trail authority.
//
// Owns the cell store (0.25 m grid of deposits on floors, pool surfaces, and
// prop tops), the per-kind fill tanks, ignition + burn propagation along
// connected cells, gunpowder pile detonation, and gasoline puddle spreading.
//
// Runs inside the sim worker once per tick after hazards. Placement commands
// arrive from the renderer as aim rays; the sim resolves them against real
// Rapier geometry so deposits can't be faked. All state is event-sourced to
// the renderer via `trail_delta` / `trail_reset` / `powder_state` events —
// the renderer keeps no authoritative copy.
// ============================================================================

import {
  POWDER_KINDS,
  TRAIL_BURN_RADIUS,
  TRAIL_CELL,
  TRAIL_CHAR_FADE,
  TRAIL_DEPOSIT_CAP_PER_AIM,
  TRAIL_IGNITION_CAP_PER_TICK,
  TRAIL_LINE_MAX_CELLS,
  TRAIL_MAX_CELLS,
  TRAIL_MAX_PER_COLUMN,
  TRAIL_MIN_NORMAL_Y,
  TRAIL_POUR_MAX_RANGE,
  TrailCellState,
  powderKind,
  trailCol,
  trailColCenter,
  trailColKey,
  type PowderKind,
  type TrailAnchorData,
  type TrailCellSave,
  type TrailCellWire,
  type TrailDeltaData,
  type TrailPreviewData,
  type TrailSaveData,
} from "./trails";

type Vec3 = [number, number, number];
type Quat = [number, number, number, number];

// ── Local math helpers (kept tiny — avoids pulling the portals module) ──────

function quatRotateVec(q: Quat, v: Vec3): Vec3 {
  const [qx, qy, qz, qw] = q;
  // t = 2 * cross(q.xyz, v)
  const tx = 2 * (qy * v[2] - qz * v[1]);
  const ty = 2 * (qz * v[0] - qx * v[2]);
  const tz = 2 * (qx * v[1] - qy * v[0]);
  return [
    v[0] + qw * tx + (qy * tz - qz * ty),
    v[1] + qw * ty + (qz * tx - qx * tz),
    v[2] + qw * tz + (qx * ty - qy * tx),
  ];
}

function quatConj(q: Quat): Quat {
  return [-q[0], -q[1], -q[2], q[3]];
}

/** world = pos + quat * local */
function anchorToWorld(pos: Vec3, quat: Quat, local: Vec3, out: Vec3): void {
  const r = quatRotateVec(quat, local);
  out[0] = pos[0] + r[0];
  out[1] = pos[1] + r[1];
  out[2] = pos[2] + r[2];
}

/** local = quat⁻¹ * (world - pos) */
function worldToAnchor(pos: Vec3, quat: Quat, world: Vec3, out: Vec3): void {
  const d: Vec3 = [world[0] - pos[0], world[1] - pos[1], world[2] - pos[2]];
  const r = quatRotateVec(quatConj(quat), d);
  out[0] = r[0]; out[1] = r[1]; out[2] = r[2];
}

// ── Host interface (implemented by sim-worker-web) ─────────────────────────

export interface TrailHit {
  point: Vec3;
  normal: Vec3;
  /** Prop entityId struck, or 0 for static world geometry. */
  entityId: number;
}

export interface TrailHost {
  emit(kind: string, data: unknown): void;
  /** First surface hit along the ray (statics + props; player excluded). */
  raycastSurface(origin: Vec3, dir: Vec3, maxDist: number): TrailHit | null;
  /** Drop a probe straight down from above `p`. Used to re-ground cells whose
   *  prop anchor vanished and to trace straight-line fills over height steps. */
  projectDown(p: Vec3, maxDrop: number): TrailHit | null;
  /** Current world transform of a prop for anchored cells. Writes pos/rot
   *  into the out-tuples; returns false when the prop is gone. */
  propTransform(entityId: number, outPos: Vec3, outRot: Quat): boolean;
  /** Visit each prop whose SAB position lies within `r` of (x,y,z). */
  forEachPropNear(x: number, y: number, z: number, r: number,
    cb: (entityId: number, px: number, py: number, pz: number) => void): void;
  /** Set a flammable prop on fire (hazard bridge). */
  igniteProp(entityId: number): void;
  /** Queue a detonation (hazard bridge — never re-entrant). */
  explode(x: number, y: number, z: number, radius: number, power: number): void;
  /** Connected players' pids — burning cells check contact per player. */
  playerPids(): Iterable<number>;
  damagePlayer(pid: number, amount: number, cause: string): void;
  playerFeet(pid: number): readonly [number, number, number];
  /** Liquid surface under a point — null when outside every footprint or the
   *  point is above the surface (probe y just below surface counts). */
  liquidAt(x: number, y: number, z: number): { surfaceY: number; extinguishes: boolean } | null;
}

// ── Cell ────────────────────────────────────────────────────────────────────

export interface TrailCell {
  id: number;
  kind: PowderKind;
  /** Current world position (resolved per tick for anchored cells). */
  x: number; y: number; z: number;
  /** Surface normal (world-space; rotated with the anchor prop). */
  nx: number; ny: number; nz: number;
  /** Fill amount in this cell — >1 reads as puddle/pile. */
  amount: number;
  state: TrailCellState;
  /** Amberstone power level 0..1 (glow). */
  power: number;
  /** Prop entityId this cell rides (0 = static). */
  anchorEnt: number;
  /** Anchor-local offset + normal (only meaningful when anchorEnt ≠ 0). */
  lx: number; ly: number; lz: number;
  lnx: number; lny: number; lnz: number;
  /** Column-map membership key (recomputed when an anchored cell moves). */
  colKey: number;
  /** Sim-time at which this cell should catch fire (Infinity = not queued). */
  igniteAt: number;
  /** Remaining burn time (Burning) or fade time (Charred). */
  burnT: number;
  /** Total burn duration (for renderer fade). */
  burnDur: number;
  /** Queue flag — cell wants to spill excess into a neighbor column. */
  queuedSettle: boolean;
}

// ── Tunables ────────────────────────────────────────────────────────────────

/** Freehand stroke samples are spaced this far apart along the aim path. */
const STROKE_STEP = TRAIL_CELL * 0.6;
/** Max stroke length per aim tick (beyond this the seam jumps, no fill). */
const STROKE_MAX_LEN = 3.0;

/** Per-kind spread behavior — gasoline levels outward into a puddle (GTA-style
 *  horizontal expansion), gunpowder cascades off a heap once it outgrows its
 *  neighbors (angle-of-repose, keeps a cone profile). */
interface SpreadDef {
  /** Source starts spilling once its amount exceeds this. */
  at: number;
  /** Source never drains below this via spreading (residue stays behind). */
  keep: number;
  /** Spreading into a neighbor stops once the level gap shrinks to this —
   *  near-zero for liquids (flat puddle), larger for powder (cone slopes). */
  margin: number;
  /** Max units moved per settle op. */
  rate: number;
}
const SPREAD: Partial<Record<PowderKind, SpreadDef>> = {
  gasoline: { at: 1.15, keep: 0.35, margin: 0.2, rate: 0.55 },
  // Sandpile: no keep floor — a cell sheds whenever it outgrows its lowest
  // neighbor by >margin, so heaps relax into a ~3-units-per-cell terraced
  // cone. Deposits under `at` stay put (fuse lines don't creep).
  gunpowder: { at: 4.0, keep: 0.0, margin: 3.0, rate: 1.2 },
};
/** Settle operations per tick (keeps spread viscous, bounded). */
const SPREAD_OPS_PER_TICK = 18;
/** A spread target surface this far above the source can't be reached —
 *  liquids and powder both only flow downhill/level. */
const SPREAD_UPHILL = 0.05;
/** Cells within this radius of an ignite point catch fire. */
const IGNITE_HIT_RADIUS = 0.6;
/** Burning cells ignite props within this radius (staggered 4-tick scan). */
const PROP_IGNITE_RADIUS = 0.7;
/** Player takes contact damage standing in a burning cell. */
const PLAYER_BURN_RADIUS = 0.5;
const PLAYER_BURN_DPS = 30;
/** Vertical tolerance when matching same-cell deposits / burn neighbors. */
const SAME_CELL_DY = TRAIL_CELL * 1.5;
/** Render lift applied at creation so decals sit just proud of the surface.
 *  Saved cell y already includes it — restore must NOT re-apply or every
 *  save/load cycle ratchets cells upward. */
const CELL_LIFT = 0.015;

// ── System ──────────────────────────────────────────────────────────────────

export class TrailSystem {
  private host: TrailHost;
  private cells = new Map<number, TrailCell>();
  private columns = new Map<number, TrailCell[]>();
  private nextId = 1;
  private simTime = 0;
  private tick = 0;

  /** Per-kind tank fill (units). */
  private fills: Record<PowderKind, number> = {
    gasoline: POWDER_KINDS.gasoline.tankCap,
    gunpowder: POWDER_KINDS.gunpowder.tankCap,
    amberstone: POWDER_KINDS.amberstone.tankCap,
  };

  /** Freehand stroke seam — last world aim hit per active pour (gap fill). */
  private strokeSeam: Vec3 | null = null;
  /** Straight-line placement state. */
  private lineAnchor: { p: Vec3; n: Vec3; kind: PowderKind; snap: boolean; entityId: number } | null = null;
  private lineEnd: Vec3 | null = null;

  /** Dirty cell ids → emitted as upserts at the end of update(). */
  private dirty = new Set<number>();
  private removedIds: number[] = [];
  /** Cells pending puddle spill (ids; resolved through byId). */
  private settleQueue: number[] = [];
  /** Cells that lost their anchor and need re-grounding (ids). */
  private orphanQueue: number[] = [];
  /** Last preview point emitted (dedupe spam). */
  private lastPreview: Vec3 | null = null;
  /** Fill values as last reported — emit powder_state only on change. */
  private lastFillReport: Record<PowderKind, number> = {
    gasoline: -1, gunpowder: -1, amberstone: -1,
  };

  /** Deterministic LCG for spread direction (no Math.random in sim state). */
  private lcg = 0x2545F491;
  private rand(): number {
    this.lcg = (Math.imul(this.lcg, 1103515245) + 12345) & 0x7fffffff;
    return this.lcg / 0x7fffffff;
  }

  constructor(host: TrailHost) {
    this.host = host;
  }

  // ── Queries ────────────────────────────────────────────────────────────

  cellCount(): number { return this.cells.size; }
  fillOf(kind: PowderKind): number { return this.fills[kind]; }

  /** Emit powder_state for every kind (post-init so the HUD meter starts full). */
  reportAllFills(): void {
    for (const k of (Object.keys(this.fills) as PowderKind[]).values()) this.emitFill(k, true);
  }

  /** Count of burning cells (tests / HUD). */
  burningCount(): number {
    let n = 0;
    for (const c of this.cells.values()) if (c.state === TrailCellState.Burning) n++;
    return n;
  }

  // ── Commands ───────────────────────────────────────────────────────────

  /** LMB-held aim: raycast the aim and pour along the stroke. */
  pourAim(kind: PowderKind, origin: Vec3, dir: Vec3, snap: boolean): void {
    const def = powderKind(kind);
    const hit = this.host.raycastSurface(origin, dir, TRAIL_POUR_MAX_RANGE);
    if (!hit || hit.normal[1] < TRAIL_MIN_NORMAL_Y) {
      // No depositable surface — keep the seam so a miss mid-stroke doesn't
      // teleport the trail when the aim re-lands.
      return;
    }
    let px = hit.point[0], py = hit.point[1], pz = hit.point[2];
    let nx = hit.normal[0], ny = hit.normal[1], nz = hit.normal[2];
    let entityId = hit.entityId;

    // Surface-float rule: aim lands inside a liquid footprint below the
    // surface. Gasoline floats — deposit on the surface plane; other kinds
    // fizzle (no deposit underwater).
    const liq = this.host.liquidAt(px, py, pz);
    if (liq && py < liq.surfaceY - 0.02) {
      if (!def.floats) { this.strokeSeam = null; return; }
      py = liq.surfaceY + 0.02;
      nx = 0; ny = 1; nz = 0;
      entityId = 0;
    }

    const target: Vec3 = snap
      ? [trailColCenter(trailCol(px)), py, trailColCenter(trailCol(pz))]
      : [px, py, pz];

    let budget = Math.min(def.depositPerAim, this.fills[kind]);
    if (budget <= 0) { this.strokeSeam = target; return; }

    const from = this.strokeSeam;
    const segLen = from
      ? Math.hypot(target[0] - from[0], target[1] - from[1], target[2] - from[2])
      : 0;
    // Deposit along the seam→aim segment so fast mouse movement lays a
    // continuous trail instead of a dotted line. A seam jump longer than
    // STROKE_MAX_LEN (aim teleported across the map) deposits just the
    // landing cell — no fake fill across empty space.
    const interpolate = !!from && segLen <= STROKE_MAX_LEN;
    const steps = interpolate
      ? Math.max(1, Math.min(Math.ceil(segLen / STROKE_STEP), TRAIL_DEPOSIT_CAP_PER_AIM))
      : 1;
    for (let i = 1; i <= steps; i++) {
      if (budget < def.costPerCell) break;
      const t = i / steps;
      const p: Vec3 = interpolate
        ? [from![0] + (target[0] - from![0]) * t,
           from![1] + (target[1] - from![1]) * t,
           from![2] + (target[2] - from![2]) * t]
        : target;
      const deposited = this.deposit(kind, p, [nx, ny, nz], entityId, snap, 1);
      budget -= deposited * def.costPerCell;
      if (deposited <= 0 && snap) break; // occupied cell — stop stacking
    }
    this.strokeSeam = target;
    this.emitFill(kind);
  }

  /** LMB released — break the stroke seam (next pour starts a new stroke). */
  pourEnd(_kind?: PowderKind): void {
    this.strokeSeam = null;
  }

  /** RMB down — anchor the straight line at the aim hit. */
  trailLineStart(kind: PowderKind, origin: Vec3, dir: Vec3, snap: boolean): void {
    const hit = this.host.raycastSurface(origin, dir, TRAIL_POUR_MAX_RANGE);
    if (!hit || hit.normal[1] < TRAIL_MIN_NORMAL_Y) { this.clearLine(); return; }
    const liq = this.host.liquidAt(hit.point[0], hit.point[1], hit.point[2]);
    if (liq && hit.point[1] < liq.surfaceY - 0.02) {
      if (!powderKind(kind).floats) { this.clearLine(); return; }
      hit.point[1] = liq.surfaceY + 0.02;
      hit.normal = [0, 1, 0];
      hit.entityId = 0;
    }
    this.lineAnchor = { p: [...hit.point] as Vec3, n: [...hit.normal] as Vec3, kind, snap, entityId: hit.entityId };
    this.lineEnd = [...hit.point] as Vec3;
    this.host.emit("trail_anchor", { a: this.lineAnchor.p } satisfies TrailAnchorData);
  }

  /** RMB held — refresh the ghost end point + emit trail_preview for the HUD. */
  trailLinePreview(kind: PowderKind, origin: Vec3, dir: Vec3, snap: boolean): void {
    if (!this.lineAnchor) return;
    const hit = this.host.raycastSurface(origin, dir, TRAIL_POUR_MAX_RANGE);
    if (!hit || hit.normal[1] < TRAIL_MIN_NORMAL_Y) return;
    let px = hit.point[0], py = hit.point[1], pz = hit.point[2];
    const liq = this.host.liquidAt(px, py, pz);
    if (liq && py < liq.surfaceY - 0.02) {
      if (!powderKind(kind).floats) return;
      py = liq.surfaceY + 0.02;
    }
    if (snap) {
      // Axis-locked: constrain the end to the dominant horizontal axis
      // through the anchor so lines snap to X or Z runs.
      const a = this.lineAnchor.p;
      if (Math.abs(px - a[0]) >= Math.abs(pz - a[2])) pz = a[2];
      else px = a[0];
      px = trailColCenter(trailCol(px));
      pz = trailColCenter(trailCol(pz));
    }
    this.lineEnd = [px, py, pz];
    if (!this.lastPreview
      || Math.hypot(px - this.lastPreview[0], py - this.lastPreview[1], pz - this.lastPreview[2]) > 0.03) {
      this.lastPreview = this.lineEnd;
      this.host.emit("trail_preview", { b: this.lineEnd } satisfies TrailPreviewData);
    }
  }

  /** RMB released — deposit cells along anchor → end. */
  trailLine(kind: PowderKind): void {
    const a = this.lineAnchor;
    const b = this.lineEnd;
    this.clearLine();
    if (!a || !b || a.kind !== kind) return;
    const def = powderKind(kind);
    const dist = Math.hypot(b[0] - a.p[0], b[1] - a.p[1], b[2] - a.p[2]);
    if (dist < TRAIL_CELL * 0.5) {
      // Click without drag — single cell at the anchor.
      this.deposit(kind, a.p, a.n, a.entityId, a.snap, 1);
      this.emitFill(kind);
      return;
    }
    const steps = Math.min(Math.ceil(dist / (TRAIL_CELL * 0.8)), TRAIL_LINE_MAX_CELLS);
    for (let i = 0; i <= steps; i++) {
      if (this.fills[kind] < def.costPerCell) break;
      const t = i / steps;
      let sx = a.p[0] + (b[0] - a.p[0]) * t;
      let sz = a.p[2] + (b[2] - a.p[2]) * t;
      const sy = a.p[1] + (b[1] - a.p[1]) * t;
      if (a.snap) {
        // Quantize to column centers along the locked axis.
        sx = trailColCenter(trailCol(sx));
        sz = trailColCenter(trailCol(sz));
      }
      // Follow terrain: drop a probe onto the sampled column so the line
      // climbs prop tops and dips into basins instead of tunneling.
      const hit = this.host.projectDown([sx, sy + 1.0, sz], 2.5);
      if (!hit || hit.normal[1] < TRAIL_MIN_NORMAL_Y) continue;
      const liq = this.host.liquidAt(hit.point[0], hit.point[1], hit.point[2]);
      let p = hit.point;
      let ent = hit.entityId;
      let n = hit.normal;
      if (liq && p[1] < liq.surfaceY - 0.02) {
        if (!def.floats) continue;
        p = [p[0], liq.surfaceY + 0.02, p[2]];
        n = [0, 1, 0];
        ent = 0;
      }
      this.deposit(kind, p, n, ent, a.snap, 1);
    }
    this.emitFill(kind);
  }

  /** Tool switch / lock lost — drop the line ghost with no deposit. */
  trailLineCancel(): void {
    this.clearLine();
  }

  /** Refill a kind's tank to full. */
  refillPowder(kind: PowderKind): void {
    this.fills[kind] = POWDER_KINDS[kind].tankCap;
    this.emitFill(kind, true);
  }

  /** Firegun secondary — ignite cells/props along the aim ray. */
  igniteAt(origin: Vec3, dir: Vec3): void {
    const hit = this.host.raycastSurface(origin, dir, TRAIL_POUR_MAX_RANGE);
    if (hit) {
      this.igniteNear(hit.point[0], hit.point[1], hit.point[2], IGNITE_HIT_RADIUS, true);
      if (hit.entityId > 0) this.host.igniteProp(hit.entityId);
      return;
    }
    // Ray missed geometry — still try igniting along the ray's last reach
    // (e.g. cells floating on water with no geometry below the surface point).
    const px = origin[0] + dir[0] * 6, py = origin[1] + dir[1] * 6, pz = origin[2] + dir[2] * 6;
    this.igniteNear(px, py, pz, IGNITE_HIT_RADIUS, true);
  }

  /** Hazard bridge: an explosion at (x,y,z) ignites nearby trail cells. */
  igniteNear(x: number, y: number, z: number, radius: number, immediate = false): void {
    this.forEachCellNear(x, z, radius + TRAIL_CELL, (c) => {
      if (c.state !== TrailCellState.Idle) return;
      const def = powderKind(c.kind);
      if (!def.burnable) return;
      const dx = c.x - x, dy = c.y - y, dz = c.z - z;
      const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
      if (d > radius + TRAIL_CELL * 0.5) return;
      const speed = Math.max(0.5, def.propagationSpeed);
      const delay = immediate ? 0 : d / speed;
      c.igniteAt = Math.min(c.igniteAt, this.simTime + delay);
    });
  }

  /** Burning prop spreads fire into adjacent trail cells (hazard bridge). */
  igniteFromProp(x: number, y: number, z: number, radius: number): void {
    this.igniteNear(x, y, z, radius, false);
  }

  /** QA/debug: set amberstone power on cells near a point. */
  setAmberPower(position: Vec3, radius: number, power: number): void {
    const p = Math.max(0, Math.min(1, power));
    this.forEachCellNear(position[0], position[2], radius, (c) => {
      if (c.kind !== "amberstone") return;
      const dx = c.x - position[0], dy = c.y - position[1], dz = c.z - position[2];
      if (dx * dx + dy * dy + dz * dz > radius * radius) return;
      c.power = p;
      this.dirty.add(c.id);
    });
  }

  /** A prop was removed — detach its cells and queue re-grounding. */
  notifyPropRemoved(entityId: number): void {
    for (const c of this.cells.values()) {
      if (c.anchorEnt === entityId) {
        c.anchorEnt = 0;
        this.orphanQueue.push(c.id);
      }
    }
  }

  /** Wipe every cell (clear all / save restore). */
  clearAll(): void {
    this.cells.clear();
    this.columns.clear();
    this.dirty.clear();
    this.removedIds.length = 0;
    this.settleQueue.length = 0;
    this.orphanQueue.length = 0;
    this.strokeSeam = null;
    this.clearLine();
    this.host.emit("trail_reset", { reason: "clear" });
  }

  /** Clear props wipe — trails anchored to props re-ground; the rest stay. */
  notifyPropsCleared(): void {
    for (const c of this.cells.values()) {
      if (c.anchorEnt !== 0) {
        c.anchorEnt = 0;
        this.orphanQueue.push(c.id);
      }
    }
  }

  // ── Save / load ────────────────────────────────────────────────────────

  serialize(): TrailSaveData {
    const cells: TrailCellSave[] = [];
    for (const c of this.cells.values()) {
      if (c.state === TrailCellState.Charred) continue;
      cells.push({
        x: c.x, y: c.y, z: c.z,
        nx: c.nx, ny: c.ny, nz: c.nz,
        kind: c.kind, amount: c.amount, power: c.power,
        anchorEnt: c.anchorEnt, lx: c.lx, ly: c.ly, lz: c.lz,
      });
    }
    return { cells, fills: { ...this.fills } };
  }

  /** Restore after props are respawned — anchor ids pass through idRemap. */
  restore(data: TrailSaveData | undefined, idRemap?: Map<number, number>): void {
    this.clearAll();
    if (!data || !Array.isArray(data.cells)) return;
    for (const s of data.cells.values()) {
      const kind = s.kind;
      if (!POWDER_KINDS[kind]) continue;
      let anchorEnt = s.anchorEnt ?? 0;
      if (anchorEnt !== 0 && idRemap) anchorEnt = idRemap.get(anchorEnt) ?? 0;
      const cell = this.createCell(
        kind, [s.x, s.y, s.z], [s.nx, s.ny, s.nz],
        s.amount ?? 1, anchorEnt, false,
      );
      if (!cell) continue;
      cell.power = s.power ?? 0;
      // Saved local offsets win when present; when absent (old saves) keep
      // the offsets createCell derived from the world position — writing
      // zeros would snap the cell to the prop's origin.
      if (anchorEnt !== 0) {
        if (s.lx !== undefined) {
          cell.lx = s.lx; cell.ly = s.ly ?? 0; cell.lz = s.lz ?? 0;
        }
      } else {
        // Re-seat static cells on the real surface below — a stale save may
        // carry heights drifted by repeated restore cycles (or geometry that
        // changed under the cell). Cells with no valid seat are dropped.
        this.seatCell(cell, cell.y + 0.02, 4);
        if (!this.cells.has(cell.id)) continue;
      }
      this.dirty.add(cell.id);
    }
    if (data.fills) {
      for (const k of (Object.keys(this.fills) as PowderKind[]).values()) {
        const f = data.fills[k];
        if (typeof f === "number") this.fills[k] = Math.max(0, Math.min(POWDER_KINDS[k].tankCap, f));
      }
      for (const k of (Object.keys(this.fills) as PowderKind[]).values()) this.emitFill(k, true);
    }
    this.flushDelta();
  }

  // ── Per-tick update ────────────────────────────────────────────────────

  update(dt: number): void {
    this.tick++;
    this.simTime += dt;

    this.resolveAnchored();
    this.processOrphans();
    this.processIgnitions(dt);
    this.processBurning(dt);
    this.processCharred(dt);
    this.processSpread();

    this.flushDelta();
  }

  // ── Internals ──────────────────────────────────────────────────────────

  private clearLine(): void {
    if (this.lineAnchor || this.lineEnd) {
      this.host.emit("trail_anchor", { a: null } satisfies TrailAnchorData);
      this.host.emit("trail_preview", { b: null } satisfies TrailPreviewData);
    }
    this.lineAnchor = null;
    this.lineEnd = null;
    this.lastPreview = null;
  }

  /** Deposit `amount` of `kind` at world pos. Merges into an existing same-kind
   *  cell in the column when one is at a compatible height; otherwise stacks a
   *  new cell. Returns units actually stored (0 when denied). */
  private deposit(
    kind: PowderKind, p: Vec3, n: Vec3,
    entityId: number, snap: boolean, amount: number,
  ): number {
    if (this.cells.size >= TRAIL_MAX_CELLS) return 0;
    const def = powderKind(kind);
    if (this.fills[kind] < def.costPerCell) return 0;

    const ix = trailCol(p[0]);
    const iz = trailCol(p[2]);
    const key = trailColKey(ix, iz);
    const col = this.columns.get(key);
    if (col) {
      let saturated = false;
      for (let i = 0; i < col.length; i++) {
        const c = col[i];
        if (c.kind !== kind || c.state === TrailCellState.Charred) continue;
        if (Math.abs(c.y - p[1]) > SAME_CELL_DY) continue;
        // Merge: grow the existing cell's amount.
        const room = Math.max(0, def.cellCap - c.amount);
        if (room <= 0) { saturated = true; continue; }
        const added = Math.min(room, amount);
        c.amount += added;
        this.maybeQueueSpread(c);
        this.dirty.add(c.id);
        this.fills[kind] = Math.max(0, this.fills[kind] - added * def.costPerCell);
        return added;
      }
      if (saturated) {
        // Same-level cells are saturated — spreadable materials shed the
        // overflow sideways (puddle grows, heap widens) instead of stacking
        // a hidden duplicate layer on the same spot.
        if (def.puddles && SPREAD[kind]) {
          const placed = this.overflowDeposit(kind, p, amount, ix, iz);
          if (placed > 0) return placed;
        }
        if (col.length >= TRAIL_MAX_PER_COLUMN) return 0;
      } else if (col.length >= TRAIL_MAX_PER_COLUMN) return 0;
    }

    const cell = this.createCell(kind, p, n, amount, entityId);
    if (!cell) return 0;
    this.fills[kind] = Math.max(0, this.fills[kind] - amount * def.costPerCell);
    this.dirty.add(cell.id);
    // Dropping a cell next to an already-burning neighbor catches fire
    // (pouring gas into flames).
    this.igniteOnContact(cell);
    return amount;
  }

  /** Queue a cell for settling once it holds more than its kind's spread
   *  threshold (puddle spill / heap cascade). */
  private maybeQueueSpread(c: TrailCell): void {
    const sd = SPREAD[c.kind];
    if (!sd || !powderKind(c.kind).puddles) return;
    if (c.queuedSettle || c.state !== TrailCellState.Idle) return;
    if (c.amount < sd.at) return;
    c.queuedSettle = true;
    this.settleQueue.push(c.id);
  }

  /** Dropping a cell next to an already-burning neighbor catches fire. */
  private igniteOnContact(cell: TrailCell): void {
    const def = powderKind(cell.kind);
    if (!def.burnable) return;
    this.forEachCellNear(cell.x, cell.z, TRAIL_BURN_RADIUS, (o) => {
      if (o === cell || o.state !== TrailCellState.Burning) return;
      const dx = o.x - cell.x, dy = o.y - cell.y, dz = o.z - cell.z;
      const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
      if (d <= TRAIL_BURN_RADIUS) {
        cell.igniteAt = Math.min(cell.igniteAt, this.simTime + d / Math.max(0.5, def.propagationSpeed));
      }
    });
  }

  /** Deposit-time overflow: the aimed column is saturated, so put `amount`
   *  into the lowest-level adjacent column instead. Charges the tank like a
   *  normal deposit. Returns units stored (0 = nowhere to go). */
  private overflowDeposit(
    kind: PowderKind, p: Vec3, amount: number, ix: number, iz: number,
  ): number {
    const def = powderKind(kind);
    const start = (this.rand() * 4) | 0;
    const cands: Array<{ cell: TrailCell | null; ox: number; oz: number; level: number }> = [];
    for (let k = 0; k < 4; k++) {
      const [ox, oz] = NEIGHBOR_COLS_4[(start + k) & 3];
      const ncol = this.columns.get(trailColKey(ix + ox, iz + oz));
      let target: TrailCell | null = null;
      let level = Infinity;
      if (ncol) {
        let saturatedHere = false;
        for (const o of ncol.values()) {
          if (o.kind !== kind || o.state === TrailCellState.Charred) continue;
          if (Math.abs(o.y - p[1]) > SAME_CELL_DY) continue;
          if (o.amount >= def.cellCap - 1e-6) { saturatedHere = true; continue; }
          if (o.amount < level) { target = o; level = o.amount; }
        }
        // A saturated same-level cell means the heap there is already maxed —
        // don't stack a hidden duplicate layer; look for a lower neighbor.
        if (saturatedHere && !target) continue;
        if (!target && ncol.length >= TRAIL_MAX_PER_COLUMN) continue;
      }
      cands.push({ cell: target, ox, oz, level: target ? level : 0 });
    }
    cands.sort((a, b) => a.level - b.level);
    for (let k = 0; k < cands.length; k++) {
      const cand = cands[k];
      if (cand.cell) {
        const add = Math.min(def.cellCap - cand.cell.amount, amount);
        cand.cell.amount += add;
        this.maybeQueueSpread(cand.cell);
        this.dirty.add(cand.cell.id);
        this.fills[kind] = Math.max(0, this.fills[kind] - add * def.costPerCell);
        return add;
      }
      const nx = trailColCenter(ix + cand.ox);
      const nz = trailColCenter(iz + cand.oz);
      const spot = this.spillSurface(kind, p[1], nx, nz);
      if (!spot) continue;
      // The projected surface may sit at a different height than the source —
      // merge into a same-kind cell already at that level before creating.
      const ncol = this.columns.get(trailColKey(ix + cand.ox, iz + cand.oz));
      const existing = ncol
        ? this.mergeableInColumn(ncol, kind, spot.p[1], def)
        : null;
      if (existing) {
        const add = Math.min(def.cellCap - existing.amount, amount);
        existing.amount += add;
        this.maybeQueueSpread(existing);
        this.dirty.add(existing.id);
        this.fills[kind] = Math.max(0, this.fills[kind] - add * def.costPerCell);
        return add;
      }
      const cell = this.createCell(kind, spot.p, spot.n, amount, spot.ent);
      if (!cell) continue;
      this.fills[kind] = Math.max(0, this.fills[kind] - amount * def.costPerCell);
      this.dirty.add(cell.id);
      this.igniteOnContact(cell);
      this.maybeQueueSpread(cell);
      return amount;
    }
    return 0;
  }

  /** First same-kind cell in a column near height `y` with room for more. */
  private mergeableInColumn(
    col: TrailCell[], kind: PowderKind, y: number, def: { cellCap: number },
  ): TrailCell | null {
    for (const o of col.values()) {
      if (o.kind !== kind || o.state === TrailCellState.Charred) continue;
      if (Math.abs(o.y - y) > SAME_CELL_DY) continue;
      if (o.amount < def.cellCap - 1e-6) return o;
    }
    return null;
  }

  /** Resolve the real surface under a spread target column: ray down, reject
   *  walls/uphill climbs, snap floaters to a liquid surface (or refuse to
   *  spread under it for sinkers). */
  private spillSurface(
    kind: PowderKind, srcY: number, nx: number, nz: number,
  ): { p: Vec3; n: Vec3; ent: number } | null {
    const hit = this.host.projectDown([nx, srcY + 0.3, nz], 1.8);
    if (!hit || hit.normal[1] < TRAIL_MIN_NORMAL_Y) return null;
    if (hit.point[1] > srcY + SPREAD_UPHILL) return null;
    let y = hit.point[1];
    let n = hit.normal;
    let ent = hit.entityId;
    const liq = this.host.liquidAt(nx, y + 0.05, nz);
    if (liq && y < liq.surfaceY - 0.02) {
      if (!powderKind(kind).floats) return null;
      // Float to the surface — but only when the surface is within reach of
      // the source level. The raycast-hit uphill check ran before this, so
      // without a second check a ground puddle would climb a pool wall and
      // teleport cells up onto raised water (round pool).
      if (liq.surfaceY + 0.02 > srcY + SPREAD_UPHILL) return null;
      y = liq.surfaceY + 0.02;
      n = [0, 1, 0];
      ent = 0;
    }
    return { p: [nx, y, nz], n, ent };
  }

  private createCell(kind: PowderKind, p: Vec3, n: Vec3, amount: number, entityId: number, lift = true): TrailCell | null {
    if (this.cells.size >= TRAIL_MAX_CELLS) return null;
    const ix = trailCol(p[0]);
    const iz = trailCol(p[2]);
    const key = trailColKey(ix, iz);
    const cy = p[1] + (lift ? CELL_LIFT : 0);
    const cell: TrailCell = {
      id: this.nextId++,
      kind,
      x: p[0], y: cy, z: p[2],
      nx: n[0], ny: n[1], nz: n[2],
      amount: Math.min(amount, powderKind(kind).cellCap),
      state: TrailCellState.Idle,
      power: 0,
      anchorEnt: entityId,
      lx: 0, ly: 0, lz: 0,
      lnx: n[0], lny: n[1], lnz: n[2],
      colKey: key,
      igniteAt: Infinity,
      burnT: 0, burnDur: 0,
      queuedSettle: false,
    };
    // Anchor to the struck prop: store the hit in prop-local space so the
    // cell rides the prop's transform.
    if (entityId > 0) {
      const pos: Vec3 = [0, 0, 0];
      const rot: Quat = [0, 0, 0, 1];
      if (this.host.propTransform(entityId, pos, rot)) {
        const local: Vec3 = [0, 0, 0];
        worldToAnchor(pos, rot, [p[0], cy, p[2]], local);
        cell.lx = local[0]; cell.ly = local[1]; cell.lz = local[2];
        const ln = quatRotateVec(quatConj(rot), n);
        cell.lnx = ln[0]; cell.lny = ln[1]; cell.lnz = ln[2];
      } else {
        // Anchor prop is gone (or a restored save references a prop that
        // never respawned) — detach and re-ground next tick.
        cell.anchorEnt = 0;
        this.orphanQueue.push(cell.id);
      }
    }
    this.cells.set(cell.id, cell);
    let col = this.columns.get(key);
    if (!col) { col = []; this.columns.set(key, col); }
    col.push(cell);
    return cell;
  }

  /** Remove a cell from all indexes and queue the removal event. */
  private removeCell(c: TrailCell): void {
    this.cells.delete(c.id);
    const col = this.columns.get(c.colKey);
    if (col) {
      const i = col.indexOf(c);
      if (i >= 0) col.splice(i, 1);
      if (col.length === 0) this.columns.delete(c.colKey);
    }
    this.dirty.delete(c.id);
    this.removedIds.push(c.id);
  }

  /** Visit cells in columns overlapping the XZ circle. */
  private forEachCellNear(x: number, z: number, r: number, cb: (c: TrailCell) => void): void {
    const span = Math.ceil(r / TRAIL_CELL) + 1;
    const ix0 = trailCol(x), iz0 = trailCol(z);
    for (let dx = -span; dx <= span; dx++) {
      for (let dz = -span; dz <= span; dz++) {
        const col = this.columns.get(trailColKey(ix0 + dx, iz0 + dz));
        if (!col) continue;
        for (let i = 0; i < col.length; i++) cb(col[i]);
      }
    }
  }

  /** Re-resolve anchored cells' world transforms each tick. */
  private resolveAnchored(): void {
    const pos: Vec3 = [0, 0, 0];
    const rot: Quat = [0, 0, 0, 1];
    const w: Vec3 = [0, 0, 0];
    for (const c of this.cells.values()) {
      if (c.anchorEnt === 0) continue;
      if (!this.host.propTransform(c.anchorEnt, pos, rot)) {
        // Anchor vanished mid-tick — orphan it.
        c.anchorEnt = 0;
        this.orphanQueue.push(c.id);
        continue;
      }
      anchorToWorld(pos, rot, [c.lx, c.ly, c.lz], w);
      const dx = w[0] - c.x, dy = w[1] - c.y, dz = w[2] - c.z;
      if (dx * dx + dy * dy + dz * dz < 1e-6) continue;
      c.x = w[0]; c.y = w[1]; c.z = w[2];
      const n = quatRotateVec(rot, [c.lnx, c.lny, c.lnz]);
      c.nx = n[0]; c.ny = n[1]; c.nz = n[2];
      // Migrate column membership so neighbor queries stay world-correct.
      const nk = trailColKey(trailCol(c.x), trailCol(c.z));
      if (nk !== c.colKey) {
        const oldCol = this.columns.get(c.colKey);
        if (oldCol) {
          const i = oldCol.indexOf(c);
          if (i >= 0) oldCol.splice(i, 1);
          if (oldCol.length === 0) this.columns.delete(c.colKey);
        }
        c.colKey = nk;
        let col = this.columns.get(nk);
        if (!col) { col = []; this.columns.set(nk, col); }
        col.push(c);
      }
      this.dirty.add(c.id);
    }
  }

  /** Surface under a cell for re-seating — a downward raycast, with floaters
   *  snapped up to a liquid surface (water isn't a collider, so the ray
   *  lands on the basin floor and the float check lifts the seat back).
   *  Position in the result already includes CELL_LIFT. */
  private seatBelow(c: TrailCell, probeY: number, maxDrop: number)
    : { p: Vec3; n: Vec3; ent: number } | null {
    const hit = this.host.projectDown([c.x, probeY, c.z], maxDrop);
    if (!hit || hit.normal[1] < TRAIL_MIN_NORMAL_Y) {
      // No solid seat below — a floater can still ride a liquid surface.
      const liq = this.host.liquidAt(c.x, c.y, c.z);
      if (liq && powderKind(c.kind).floats) {
        return { p: [c.x, liq.surfaceY + 0.02 + CELL_LIFT, c.z], n: [0, 1, 0], ent: 0 };
      }
      return null;
    }
    let y = hit.point[1];
    let n = hit.normal;
    let ent = hit.entityId;
    const liq = this.host.liquidAt(c.x, y + 0.05, c.z);
    if (liq && y < liq.surfaceY - 0.02 && powderKind(c.kind).floats) {
      y = liq.surfaceY + 0.02;
      n = [0, 1, 0];
      ent = 0;
    }
    return { p: [hit.point[0], y + CELL_LIFT, hit.point[2]], n, ent };
  }

  /** Land a cell on the surface under it (re-anchoring when that's a prop,
   *  migrating its column) or remove it when there's no valid seat. */
  private seatCell(c: TrailCell, probeY: number, maxDrop: number): void {
    const spot = this.seatBelow(c, probeY, maxDrop);
    if (!spot) {
      this.removeCell(c);
      return;
    }
    c.x = spot.p[0]; c.y = spot.p[1]; c.z = spot.p[2];
    c.nx = spot.n[0]; c.ny = spot.n[1]; c.nz = spot.n[2];
    if (spot.ent > 0) {
      // Landed on a prop — re-anchor.
      c.anchorEnt = spot.ent;
      const pos: Vec3 = [0, 0, 0];
      const rot: Quat = [0, 0, 0, 1];
      if (this.host.propTransform(spot.ent, pos, rot)) {
        const local: Vec3 = [0, 0, 0];
        worldToAnchor(pos, rot, [c.x, c.y, c.z], local);
        c.lx = local[0]; c.ly = local[1]; c.lz = local[2];
        const ln = quatRotateVec(quatConj(rot), [c.nx, c.ny, c.nz]);
        c.lnx = ln[0]; c.lny = ln[1]; c.lnz = ln[2];
      } else {
        c.anchorEnt = 0;
      }
    }
    const nk = trailColKey(trailCol(c.x), trailCol(c.z));
    if (nk !== c.colKey) {
      const oldCol = this.columns.get(c.colKey);
      if (oldCol) {
        const i = oldCol.indexOf(c);
        if (i >= 0) oldCol.splice(i, 1);
        if (oldCol.length === 0) this.columns.delete(c.colKey);
      }
      c.colKey = nk;
      let col = this.columns.get(nk);
      if (!col) { col = []; this.columns.set(nk, col); }
      col.push(c);
    }
    this.dirty.add(c.id);
  }

  /** Cells whose anchor vanished: drop them onto the surface below (or
   *  remove them when there's nothing to land on). */
  private processOrphans(): void {
    for (let i = 0; i < this.orphanQueue.length; i++) {
      const c = this.cells.get(this.orphanQueue[i]);
      if (!c) continue;
      this.seatCell(c, c.y + 0.1, 4);
    }
    this.orphanQueue.length = 0;
  }

  /** Ignite cells whose scheduled ignition time arrived. */
  private processIgnitions(_dt: number): void {
    let ignited = 0;
    for (const c of this.cells.values()) {
      if (ignited >= TRAIL_IGNITION_CAP_PER_TICK) break;
      if (c.igniteAt === Infinity || c.igniteAt > this.simTime) continue;
      c.igniteAt = Infinity;
      const def = powderKind(c.kind);
      if (c.state !== TrailCellState.Idle || !def.burnable) continue;
      // Submerged cells can't catch fire (gasoline floats — this only bites
      // for cells sunk under a pool surface by a later deposit path).
      const liq = this.host.liquidAt(c.x, c.y - 0.05, c.z);
      if (liq && liq.extinguishes && c.y < liq.surfaceY - 0.04) continue;

      // Gunpowder pile → detonation instead of a slow burn. A lone fuse
      // line never reaches pileAt — only a heap poured into one spot does.
      // Bigger heaps (local total above pileAt) scale the blast up to ~2×.
      if (def.pileBlastPower > 0) {
        const heap = this.heapAmount(c);
        if (heap >= def.pileAt) {
          const pileFrac = Math.min(1, Math.max(0,
            (heap - def.pileAt) / Math.max(1e-6, def.cellCap * 1.5)));
          this.host.explode(c.x, c.y, c.z,
            def.pileBlastRadius * (1 + 0.6 * pileFrac),
            def.pileBlastPower * (1 + pileFrac));
          this.removeCell(c);
          ignited++;
          continue;
        }
      }

      c.state = TrailCellState.Burning;
      c.burnDur = def.burnDuration + def.burnPerAmount * Math.max(0, c.amount - 1);
      c.burnT = c.burnDur;
      this.dirty.add(c.id);
      ignited++;

      // Schedule neighbors — flame tracks along the trail at the target
      // kind's propagation speed (a fuse zip vs a gas lick).
      for (const [ox, oz] of NEIGHBOR_COLS.values()) {
        const col = this.columns.get(trailColKey(trailCol(c.x) + ox, trailCol(c.z) + oz));
        if (!col) continue;
        for (let i = 0; i < col.length; i++) {
          const o = col[i];
          if (o === c || o.state !== TrailCellState.Idle) continue;
          const odef = powderKind(o.kind);
          if (!odef.burnable) continue;
          const dx = o.x - c.x, dy = o.y - c.y, dz = o.z - c.z;
          const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
          if (d > TRAIL_BURN_RADIUS) continue;
          const t = this.simTime + d / Math.max(0.5, odef.propagationSpeed);
          if (t < o.igniteAt) o.igniteAt = t;
        }
      }
    }
  }

  /** Total same-kind amount in c's column stack + its 8 neighbor columns
   *  at the same level — how much powder is actually heaped around this
   *  cell. Stacked cells in the same column always count (a tower is a
   *  pile); lateral neighbors must sit within the renderer's same-level
   *  height band so a step in terrain doesn't merge two deposits. */
  private heapAmount(c: TrailCell): number {
    const ix = trailCol(c.x), iz = trailCol(c.z);
    let sum = 0;
    for (let ox = -1; ox <= 1; ox++) {
      for (let oz = -1; oz <= 1; oz++) {
        const col = this.columns.get(trailColKey(ix + ox, iz + oz));
        if (!col) continue;
        const sameCol = ox === 0 && oz === 0;
        for (let i = 0; i < col.length; i++) {
          const o = col[i];
          if (o.kind !== c.kind) continue;
          if (!sameCol && Math.abs(o.y - c.y) >= TRAIL_CELL * 1.5) continue;
          sum += o.amount;
        }
      }
    }
    return sum;
  }

  /** Advance burning cells: damage reach, prop ignition, burnout. */
  private processBurning(dt: number): void {
    let burning = false;
    for (const c of this.cells.values()) {
      if (c.state !== TrailCellState.Burning) continue;
      burning = true;
      c.burnT -= dt;
      // Contact damage — standing in the flame. Radius is small, so a trail
      // underfoot applies roughly one cell's worth of DPS.
      for (const pid of this.host.playerPids()) {
        const feet = this.host.playerFeet(pid);
        const pdx = feet[0] - c.x, pdy = feet[1] + 0.2 - c.y, pdz = feet[2] - c.z;
        if (pdx * pdx + pdy * pdy + pdz * pdz < PLAYER_BURN_RADIUS * PLAYER_BURN_RADIUS) {
          this.host.damagePlayer(pid, PLAYER_BURN_DPS * dt, "fire");
        }
      }
      // Prop ignition reach — staggered: each burning cell scans every 4th
      // tick so a big fire doesn't do a full-map prop sweep per tick.
      if (((c.id + this.tick) & 3) === 0) {
        this.host.forEachPropNear(c.x, c.y, c.z, PROP_IGNITE_RADIUS, (entityId) => {
          this.host.igniteProp(entityId);
        });
      }
      if (c.burnT <= 0) {
        c.state = TrailCellState.Charred;
        c.burnT = TRAIL_CHAR_FADE;
        this.dirty.add(c.id);
      }
    }
    void burning;
  }

  /** Fade charred cells out, then remove. */
  private processCharred(dt: number): void {
    const dead: TrailCell[] = [];
    for (const c of this.cells.values()) {
      if (c.state !== TrailCellState.Charred) continue;
      c.burnT -= dt;
      if (c.burnT <= 0) dead.push(c);
    }
    for (let i = 0; i < dead.length; i++) this.removeCell(dead[i]);
  }

  /** Overfull cells shed amount into adjacent columns — gasoline levels out
   *  into a growing puddle, gunpowder heaps cascade down their own slope. */
  private processSpread(): void {
    let ops = 0;
    while (this.settleQueue.length > 0 && ops < SPREAD_OPS_PER_TICK) {
      const id = this.settleQueue.shift()!;
      const c = this.cells.get(id);
      if (!c) continue;
      c.queuedSettle = false;
      if (c.state !== TrailCellState.Idle) continue;
      // A cell already scheduled to ignite keeps its amount — a pile that's
      // about to go off shouldn't drain below the detonation threshold.
      if (c.igniteAt !== Infinity) continue;
      const sd = SPREAD[c.kind];
      if (!sd || c.amount <= sd.at) continue;
      ops++;
      this.spreadStep(c, sd);
    }
  }

  /** Move one spill's worth of amount from `c` into its lowest-level adjacent
   *  column (merge into a neighbor cell or found a new one on the real
   *  surface). No-op when every neighbor is level/saturated/blocked. */
  private spreadStep(c: TrailCell, sd: SpreadDef): void {
    const def = powderKind(c.kind);
    const ix = trailCol(c.x), iz = trailCol(c.z);
    // Deterministic LCG start so spread direction doesn't bias +x.
    const start = (this.rand() * 4) | 0;
    const cands: Array<{ cell: TrailCell | null; ox: number; oz: number; level: number }> = [];
    for (let k = 0; k < 4; k++) {
      const [ox, oz] = NEIGHBOR_COLS_4[(start + k) & 3];
      const ncol = this.columns.get(trailColKey(ix + ox, iz + oz));
      let target: TrailCell | null = null;
      let level = Infinity;
      if (ncol) {
        let saturatedHere = false;
        for (const o of ncol.values()) {
          if (o.kind !== c.kind || o.state === TrailCellState.Charred) continue;
          if (Math.abs(o.y - c.y) > SAME_CELL_DY) continue;
          if (o.amount >= def.cellCap - 1e-6) { saturatedHere = true; continue; }
          if (o.amount < level) { target = o; level = o.amount; }
        }
        if (saturatedHere && !target) continue;
        if (!target && ncol.length >= TRAIL_MAX_PER_COLUMN) continue;
      }
      const lv = target ? level : 0;
      if (c.amount - lv <= sd.margin) continue;
      cands.push({ cell: target, ox, oz, level: lv });
    }
    cands.sort((a, b) => a.level - b.level);
    for (let k = 0; k < cands.length; k++) {
      const cand = cands[k];
      if (cand.cell) {
        const room = def.cellCap - cand.cell.amount;
        const move = Math.min(sd.rate, room, c.amount - sd.keep,
          c.amount - cand.level - sd.margin);
        if (move <= 0.02) continue;
        c.amount -= move;
        cand.cell.amount += move;
        this.dirty.add(c.id);
        this.dirty.add(cand.cell.id);
        this.maybeQueueSpread(cand.cell);
        this.maybeQueueSpread(c);
        return;
      }
      const nx = trailColCenter(ix + cand.ox);
      const nz = trailColCenter(iz + cand.oz);
      const spot = this.spillSurface(c.kind, c.y, nx, nz);
      if (!spot) continue;
      // The projected surface may sit at a different height than the source —
      // merge into a same-kind cell already at that level before creating.
      const ncol = this.columns.get(trailColKey(ix + cand.ox, iz + cand.oz));
      const existing = ncol
        ? this.mergeableInColumn(ncol, c.kind, spot.p[1], def)
        : null;
      const move = Math.min(sd.rate,
        existing ? def.cellCap - existing.amount : def.cellCap,
        c.amount - sd.keep, c.amount - (existing ? existing.amount : 0) - sd.margin);
      if (move <= 0.05) continue;
      if (existing) {
        existing.amount += move;
        c.amount -= move;
        this.dirty.add(c.id);
        this.dirty.add(existing.id);
        this.maybeQueueSpread(existing);
        this.maybeQueueSpread(c);
        return;
      }
      // Free deposit (amount already paid for) — insert directly.
      const cell = this.createCell(c.kind, spot.p, spot.n, move, spot.ent);
      if (!cell) continue;
      c.amount -= move;
      this.dirty.add(c.id);
      this.dirty.add(cell.id);
      this.igniteOnContact(cell);
      this.maybeQueueSpread(cell);
      this.maybeQueueSpread(c);
      return;
    }
  }

  /** Push the accumulated dirty/removed cells as one trail_delta event. */
  private flushDelta(): void {
    if (this.dirty.size === 0 && this.removedIds.length === 0) return;
    const upserts: TrailCellWire[] = [];
    for (const id of this.dirty.values()) {
      const c = this.cells.get(id);
      if (!c) continue;
      upserts.push({
        id: c.id, x: c.x, y: c.y, z: c.z,
        nx: c.nx, ny: c.ny, nz: c.nz,
        kind: c.kind, amount: c.amount, state: c.state,
        power: c.power,
        anchorEnt: c.anchorEnt, lx: c.lx, ly: c.ly, lz: c.lz,
      });
    }
    const data: TrailDeltaData = { upserts, removes: this.removedIds.slice() };
    this.dirty.clear();
    this.removedIds.length = 0;
    this.host.emit("trail_delta", data);
  }

  /** Powder tank changed → powder_state event (deduped). */
  private emitFill(kind: PowderKind, force = false): void {
    const fill = this.fills[kind];
    if (!force && Math.abs(fill - this.lastFillReport[kind]) < 0.5) return;
    this.lastFillReport[kind] = fill;
    this.host.emit("powder_state", { kind, fill, cap: POWDER_KINDS[kind].tankCap });
  }
}

/** 8-neighborhood used for burn propagation. */
const NEIGHBOR_COLS: ReadonlyArray<readonly [number, number]> = [
  [-1, -1], [0, -1], [1, -1],
  [-1, 0],            [1, 0],
  [-1, 1],  [0, 1],   [1, 1],
];

/** 4-neighborhood for puddle spill. */
const NEIGHBOR_COLS_4: ReadonlyArray<readonly [number, number]> = [
  [1, 0], [0, 1], [-1, 0], [0, -1],
];
