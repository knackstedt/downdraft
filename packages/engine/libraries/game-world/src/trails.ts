// ============================================================================
// Trail / powder system — shared definitions consumed by BOTH the sim worker
// (authoritative cell store, fill tanks, burn propagation) and the renderer
// (instanced cell quads, fire/spark particles, line preview). Everything here
// is pure data + pure functions so the two sides never drift apart.
//
// Materials:
//   gasoline   — pourable liquid trail/puddles; ignites and fire tracks along
//                connected cells. Floats on pool surfaces (burns on water).
//   gunpowder  — fuse-like powder lines; burns fast, piles detonate.
//   amberstone — redstone-style energy dust: grid dots / free-form lines,
//                glows when powered (logic system is a later phase).
// ============================================================================

// ── Powder kinds ────────────────────────────────────────────────────────────

export type PowderKind = "gasoline" | "gunpowder" | "amberstone";

export interface PowderKindDef {
  id: PowderKind;
  label: string;
  /** Tool name shown on the toolbar / HUD. */
  toolName: string;
  // ── Visuals ──
  /** Base surface color. */
  color: [number, number, number];
  /** Additive emissive tint (amberstone glow, burning boost). */
  emissive: [number, number, number];
  /** Base alpha for the deposited quad. */
  opacity: number;
  // ── Fill / deposit ──
  /** Tank units drained per cell deposited (1 cell ≈ 0.15 m ≈ 0.5 linear ft). */
  costPerCell: number;
  /** Max `amount` a single cell may hold — overflow spreads to neighbors. */
  cellCap: number;
  /** Full tank capacity (units). */
  tankCap: number;
  /** Units added per deposit tick while pouring (pour rate). */
  depositPerAim: number;
  // ── Burning ──
  burnable: boolean;
  /** Flame/fuse propagation speed along connected cells (m/s). */
  propagationSpeed: number;
  /** Base burn duration for a single-unit cell (seconds). */
  burnDuration: number;
  /** Extra burn duration per unit of amount beyond the first. */
  burnPerAmount: number;
  /** Local same-kind heap total (column stack + same-level neighbors)
   *  ≥ pileAt → the cell detonates on ignition (gunpowder; inert for
   *  other kinds). Dust-thin fuse lines never reach this — only a pile
   *  poured into one spot does. */
  pileAt: number;
  /** Pile detonation blast (0 = never detonates). */
  pileBlastRadius: number;
  pileBlastPower: number;
  // ── Behavior flags ──
  /** Deposit spreads into neighbor columns when overfull (liquid puddles
   *  level outward; powder heaps cascade down their slope). */
  puddles: boolean;
  /** Cell floats on liquid surfaces instead of fizzling underwater. */
  floats: boolean;
}

export const POWDER_KINDS: Record<PowderKind, PowderKindDef> = {
  gasoline: {
    id: "gasoline", label: "Gasoline", toolName: "Gas Can",
    color: [0.055, 0.038, 0.016], emissive: [0, 0, 0], opacity: 0.92,
    costPerCell: 1, cellCap: 2, tankCap: 2000, depositPerAim: 8,
    burnable: true, propagationSpeed: 5.0,
    burnDuration: 2.6, burnPerAmount: 1.4,
    pileAt: 99, pileBlastRadius: 0, pileBlastPower: 0,
    puddles: true, floats: true,
  },
  gunpowder: {
    id: "gunpowder", label: "Gunpowder", toolName: "Powder Horn",
    color: [0.15, 0.14, 0.13], emissive: [0, 0, 0], opacity: 0.95,
    costPerCell: 1, cellCap: 16, tankCap: 2000, depositPerAim: 8,
    burnable: true, propagationSpeed: 9.0,
    burnDuration: 0.55, burnPerAmount: 0.3,
    pileAt: 12, pileBlastRadius: 3.5, pileBlastPower: 9,
    puddles: true, floats: false,
  },
  amberstone: {
    id: "amberstone", label: "Amberstone", toolName: "Amberstone Dust",
    color: [0.5, 0.06, 0.03], emissive: [0.5, 0.04, 0.01], opacity: 0.95,
    costPerCell: 1, cellCap: 1, tankCap: 2400, depositPerAim: 8,
    burnable: false, propagationSpeed: 0,
    burnDuration: 0, burnPerAmount: 0,
    pileAt: 99, pileBlastRadius: 0, pileBlastPower: 0,
    puddles: false, floats: false,
  },
};

export function powderKind(id: string | undefined): PowderKindDef {
  return POWDER_KINDS[(id as PowderKind) ?? "gasoline"] ?? POWDER_KINDS.gasoline;
}

// ── Grid ────────────────────────────────────────────────────────────────────

/** Cell size — one trail cell covers a 0.15 m square of surface. */
export const TRAIL_CELL = 0.15;
/** Max live cells (hard cap — keeps memory + event payloads bounded). */
export const TRAIL_MAX_CELLS = 16384;
/** Max stacked cells per XZ column (piles). */
export const TRAIL_MAX_PER_COLUMN = 4;
/** New deposits allowed per aim tick (seam-fill cap). */
export const TRAIL_DEPOSIT_CAP_PER_AIM = 12;
/** Ignitions processed per tick (the rest stay queued — still spreads fast). */
export const TRAIL_IGNITION_CAP_PER_TICK = 96;
/** Max cells a single straight-line placement may lay. */
export const TRAIL_LINE_MAX_CELLS = 1024;
/** Burn/spread reach between cell centers (m). Covers diagonal neighbors. */
export const TRAIL_BURN_RADIUS = 0.45;
/** Aim raycast max distance (m). */
export const TRAIL_POUR_MAX_RANGE = 40;
/** Minimum surface-normal Y for a deposit (floors / prop tops only). */
export const TRAIL_MIN_NORMAL_Y = 0.55;
/** Seconds a charred cell lingers before being removed. */
export const TRAIL_CHAR_FADE = 1.4;

/** Integer column index for a world coordinate. */
export function trailCol(v: number): number {
  return Math.floor(v / TRAIL_CELL);
}
/** Packed key for a column — unique within ±8 km. */
export function trailColKey(ix: number, iz: number): number {
  return (ix + 32768) * 131072 + (iz + 32768);
}
/** World-space center of a column axis. */
export function trailColCenter(ix: number): number {
  return (ix + 0.5) * TRAIL_CELL;
}

// ── Cell states ─────────────────────────────────────────────────────────────

export const enum TrailCellState {
  Idle = 0,
  Burning = 1,
  /** Burned out — fades, then the cell is removed. */
  Charred = 2,
}

// ── Wire types (sim → renderer deltas) ─────────────────────────────────────

export interface TrailCellWire {
  id: number;
  x: number; y: number; z: number;
  /** Surface normal at deposit time (quad orientation). */
  nx: number; ny: number; nz: number;
  kind: PowderKind;
  /** Fill amount in this cell (1 = single dot, >1 = puddle/pile). */
  amount: number;
  state: TrailCellState;
  /** Amberstone power level 0..1 (drives glow intensity). */
  power: number;
  /** Prop entityId this cell rides (0 = static surface). */
  anchorEnt: number;
  /** Anchor-local offset (only meaningful when anchorEnt ≠ 0). */
  lx: number; ly: number; lz: number;
}

/** Incremental cell changes — emitted once per tick when dirty. */
export interface TrailDeltaData {
  upserts: TrailCellWire[];
  removes: number[];
}

/** Full wipe (clear/load) — the renderer drops every cell. */
export interface TrailResetData {
  reason: string;
}

/** Straight-line placement ghost — anchor set on RMB-down, end follows the aim. */
export interface TrailAnchorData {
  a: [number, number, number] | null;
}
export interface TrailPreviewData {
  b: [number, number, number] | null;
}

/** Tool tank state for the HUD fill meter. */
export interface PowderStateData {
  kind: PowderKind;
  /** Remaining fill (tank units). */
  fill: number;
  /** Tank capacity. */
  cap: number;
}

// ── Serialization (save/load) ───────────────────────────────────────────────

export interface TrailCellSave {
  x: number; y: number; z: number;
  nx: number; ny: number; nz: number;
  kind: PowderKind;
  amount: number;
  power: number;
  anchorEnt: number;
  lx: number; ly: number; lz: number;
}

export interface TrailSaveData {
  cells: TrailCellSave[];
  fills: Partial<Record<PowderKind, number>>;
}
