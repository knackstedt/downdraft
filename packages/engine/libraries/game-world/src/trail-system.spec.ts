// ============================================================================
// TrailSystem unit tests — deposit/merge, fill drain, stroke interpolation,
// grid snap, ignition + propagation, gunpowder pile detonation, puddles,
// anchoring, save/load. Run with `bun test`.
// ============================================================================

import { describe, expect, it } from "bun:test";
import { POWDER_KINDS, TRAIL_CELL, type PowderKind } from "./trails";
import { TrailSystem, type TrailHit, type TrailHost } from "./trail-system";

type Vec3 = [number, number, number];
type Quat = [number, number, number, number];

// ── Test host: flat ground at y=0, controllable liquid + props ────────────

interface TestProp {
  pos: Vec3;
  rot: Quat;
}

class TestHost implements TrailHost {
  events: Array<{ kind: string; data: unknown }> = [];
  props = new Map<number, TestProp>();
  ignitedProps: number[] = [];
  explosions: Array<{ x: number; y: number; z: number; radius: number; power: number }> = [];
  playerDamage = 0;
  playerAt: Vec3 = [0, 0, 0];
  /** Liquid surface (single fake body) — null disables. */
  liquid: { x0: number; z0: number; x1: number; z1: number; surfaceY: number; extinguishes: boolean } | null = null;
  /** Flat ground height — prop surfaces are reported via propTop(). */
  groundY = 0;
  /** When set, raycasts hit a prop's top face instead of the ground. */
  propTop: { entityId: number; y: number; x0: number; z0: number; x1: number; z1: number } | null = null;

  emit(kind: string, data: unknown): void { this.events.push({ kind, data }); }

  raycastSurface(_o: Vec3, _d: Vec3, maxDist: number): TrailHit | null {
    // Aim rays point down — intersect y = groundY (or the prop top).
    const dy = _d[1];
    if (Math.abs(dy) < 1e-6) return null;
    const t = -_o[1] / dy;
    // Try the prop top first if the aim lands on it.
    const targetY = this.groundY;
    const dist = (_o[1] - targetY) / -dy;
    if (dist < 0 || dist > maxDist) return null;
    const px = _o[0] + _d[0] * dist;
    const pz = _o[2] + _d[2] * dist;
    if (this.propTop
      && px >= this.propTop.x0 && px <= this.propTop.x1
      && pz >= this.propTop.z0 && pz <= this.propTop.z1) {
      const pd = (_o[1] - this.propTop.y) / -dy;
      if (pd >= 0 && pd <= maxDist && pd <= dist + 0.001) {
        return {
          point: [_o[0] + _d[0] * pd, this.propTop.y, _o[2] + _d[2] * pd],
          normal: [0, 1, 0],
          entityId: this.propTop.entityId,
        };
      }
    }
    void t;
    return { point: [px, targetY, pz], normal: [0, 1, 0], entityId: 0 };
  }

  projectDown(p: Vec3, maxDrop: number): TrailHit | null {
    if (this.propTop
      && p[0] >= this.propTop.x0 && p[0] <= this.propTop.x1
      && p[2] >= this.propTop.z0 && p[2] <= this.propTop.z1
      && p[1] - this.propTop.y <= maxDrop) {
      return { point: [p[0], this.propTop.y, p[2]], normal: [0, 1, 0], entityId: this.propTop.entityId };
    }
    if (p[1] - this.groundY > maxDrop || p[1] < this.groundY) return null;
    return { point: [p[0], this.groundY, p[2]], normal: [0, 1, 0], entityId: 0 };
  }

  propTransform(entityId: number, outPos: Vec3, outRot: Quat): boolean {
    const p = this.props.get(entityId);
    if (!p) return false;
    outPos[0] = p.pos[0]; outPos[1] = p.pos[1]; outPos[2] = p.pos[2];
    outRot[0] = p.rot[0]; outRot[1] = p.rot[1]; outRot[2] = p.rot[2]; outRot[3] = p.rot[3];
    return true;
  }

  forEachPropNear(x: number, y: number, z: number, r: number,
    cb: (entityId: number, px: number, py: number, pz: number) => void): void {
    for (const [id, p] of this.props.entries()) {
      const dx = p.pos[0] - x, dy = p.pos[1] - y, dz = p.pos[2] - z;
      if (dx * dx + dy * dy + dz * dz <= r * r) cb(id, p.pos[0], p.pos[1], p.pos[2]);
    }
  }

  igniteProp(entityId: number): void { this.ignitedProps.push(entityId); }
  explode(x: number, y: number, z: number, radius: number, power: number): void {
    this.explosions.push({ x, y, z, radius, power });
  }
  playerPids(): Iterable<number> { return [0]; }
  damagePlayer(_pid: number, amount: number): void { this.playerDamage += amount; }
  playerFeet(_pid: number): readonly [number, number, number] { return this.playerAt; }
  liquidAt(x: number, y: number, z: number): { surfaceY: number; extinguishes: boolean } | null {
    const l = this.liquid;
    if (!l) return null;
    if (x < l.x0 || x > l.x1 || z < l.z0 || z > l.z1) return null;
    if (y > l.surfaceY + 0.5) return null;
    return { surfaceY: l.surfaceY, extinguishes: l.extinguishes };
  }
}

function makeSys(): { host: TestHost; sys: TrailSystem } {
  const host = new TestHost();
  return { host, sys: new TrailSystem(host) };
}

const DOWN: Vec3 = [0, -1, 0];
const AIM_FROM: Vec3 = [0, 5, 0];

function aimAt(x: number, y: number, z: number): { origin: Vec3; dir: Vec3 } {
  const o: Vec3 = [x, y + 5, z];
  return { origin: o, dir: DOWN };
}

function tickN(sys: TrailSystem, n: number, dt = 1 / 60): void {
  for (let i = 0; i < n; i++) sys.update(dt);
}

// ── Deposit / fill ─────────────────────────────────────────────────────────

describe("TrailSystem deposits", () => {
  it("deposits a gasoline cell at the aim hit and drains the tank", () => {
    const { sys } = makeSys();
    const start = sys.fillOf("gasoline");
    sys.pourAim("gasoline", ...Object.values(aimAt(1, 0, 1)) as [Vec3, Vec3], false);
    expect(sys.cellCount()).toBe(1);
    expect(sys.fillOf("gasoline")).toBeLessThan(start);
  });

  it("emits trail_delta upserts on tick", () => {
    const { host, sys } = makeSys();
    sys.pourAim("gasoline", ...Object.values(aimAt(0, 0, 0)) as [Vec3, Vec3], false);
    sys.update(1 / 60);
    const delta = host.events.find((e) => e.kind === "trail_delta");
    expect(delta).toBeTruthy();
    expect((delta!.data as { upserts: unknown[] }).upserts.length).toBe(1);
  });

  it("fills the stroke seam so fast aim movement lays a continuous trail", () => {
    const { sys } = makeSys();
    sys.pourAim("gasoline", ...Object.values(aimAt(0, 0, 0)) as [Vec3, Vec3], false);
    // Jump aim 1.5m along +x — interpolation must fill the gap.
    for (let i = 1; i <= 10; i++) {
      sys.pourAim("gasoline", ...Object.values(aimAt(i * 0.15, 0, 0)) as [Vec3, Vec3], false);
    }
    expect(sys.cellCount()).toBeGreaterThanOrEqual(5);
  });

  it("grid snap deposits at column centers", () => {
    const { host, sys } = makeSys();
    sys.pourAim("amberstone", ...Object.values(aimAt(0.11, 0, 0.09)) as [Vec3, Vec3], true);
    sys.update(1 / 60);
    const delta = host.events.find((e) => e.kind === "trail_delta")!.data as { upserts: Array<{ x: number; z: number }> };
    const c = delta.upserts[0];
    expect(Math.abs(c.x - (Math.floor(0.11 / TRAIL_CELL) + 0.5) * TRAIL_CELL)).toBeLessThan(1e-6);
    expect(Math.abs(c.z - (Math.floor(0.09 / TRAIL_CELL) + 0.5) * TRAIL_CELL)).toBeLessThan(1e-6);
  });

  it("pouring a lot of gasoline in one spot spreads into a horizontal puddle", () => {
    const { sys } = makeSys();
    for (let i = 0; i < 10; i++) {
      sys.pourAim("gasoline", ...Object.values(aimAt(0, 0, 0)) as [Vec3, Vec3], false);
    }
    // 10 units into one column: the cell saturates and sheds the overflow
    // sideways — a puddle, not a stack of invisible layers.
    expect(sys.cellCount()).toBeGreaterThan(1);
    const cells = [...(sys as unknown as { cells: Map<number, { x: number; z: number }> }).cells.values()];
    expect(cells.some((c) => Math.abs(c.x) > TRAIL_CELL * 0.5 || Math.abs(c.z) > TRAIL_CELL * 0.5)).toBe(true);
  });

  it("gunpowder poured in one spot accumulates into a single deep pile cell", () => {
    const { sys } = makeSys();
    for (let i = 0; i < 10; i++) {
      sys.pourAim("gunpowder", ...Object.values(aimAt(0, 0, 0)) as [Vec3, Vec3], false);
    }
    // cellCap=16 → 10 units merge into one cell (the renderer draws the 3D
    // mound) — the cascade to neighbors only kicks in near the cap.
    const cells = [...(sys as unknown as { cells: Map<number, { amount: number; kind: string }> }).cells.values()];
    const pile = cells.filter((c) => c.kind === "gunpowder");
    expect(pile.length).toBe(1);
    expect(pile[0].amount).toBeGreaterThanOrEqual(8);
  });

  it("stops depositing when the tank is empty", () => {
    const { sys } = makeSys();
    (sys as unknown as { fills: Record<PowderKind, number> }).fills.gunpowder = 3;
    for (let i = 0; i < 10; i++) {
      sys.pourAim("gunpowder", ...Object.values(aimAt(i * 0.4, 0, 0)) as [Vec3, Vec3], false);
    }
    expect(sys.fillOf("gunpowder")).toBe(0);
    // Refill restores the tank.
    sys.refillPowder("gunpowder");
    expect(sys.fillOf("gunpowder")).toBe(POWDER_KINDS.gunpowder.tankCap);
  });

  it("straight-line placement lays cells between anchor and release", () => {
    const { sys } = makeSys();
    sys.trailLineStart("gunpowder", ...Object.values(aimAt(0, 0, 0)) as [Vec3, Vec3], false);
    sys.trailLinePreview("gunpowder", ...Object.values(aimAt(4, 0, 0)) as [Vec3, Vec3], false);
    sys.trailLine("gunpowder");
    // 4m of line at 0.25m cells → ~16 cells.
    expect(sys.cellCount()).toBeGreaterThanOrEqual(10);
  });

  it("gunpowder poured underwater fizzles; gasoline floats on the surface", () => {
    const { host, sys } = makeSys();
    host.liquid = { x0: -10, z0: -10, x1: 10, z1: 10, surfaceY: 1.0, extinguishes: true };
    host.groundY = -0.5; // basin floor below the water surface
    sys.pourAim("gunpowder", ...Object.values(aimAt(0, 0, 0)) as [Vec3, Vec3], false);
    expect(sys.cellCount()).toBe(0);
    sys.pourAim("gasoline", ...Object.values(aimAt(0, 0, 0)) as [Vec3, Vec3], false);
    expect(sys.cellCount()).toBe(1);
    const delta = host.events.find((e) => e.kind === "trail_delta");
    sys.update(1 / 60);
    const d2 = host.events.filter((e) => e.kind === "trail_delta").pop()!.data as { upserts: Array<{ y: number }> };
    expect(d2.upserts[0].y).toBeGreaterThan(1.0);
    void delta;
  });
});

// ── Ignition + propagation ────────────────────────────────────────────────

describe("TrailSystem ignition", () => {
  it("ignites a cell and tracks fire along the connected trail", () => {
    const { sys } = makeSys();
    // Lay a straight 2m gas trail.
    sys.trailLineStart("gasoline", ...Object.values(aimAt(0, 0, 0)) as [Vec3, Vec3], false);
    sys.trailLinePreview("gasoline", ...Object.values(aimAt(2, 0, 0)) as [Vec3, Vec3], false);
    sys.trailLine("gasoline");
    const n = sys.cellCount();
    expect(n).toBeGreaterThanOrEqual(6);

    sys.igniteNear(0, 0, 0, 0.5, true);
    tickN(sys, 2);
    expect(sys.burningCount()).toBeGreaterThanOrEqual(1);
    // Fire propagates at 5 m/s — after ~0.6s it should cover ~3m of trail.
    tickN(sys, 40);
    expect(sys.burningCount()).toBeGreaterThanOrEqual(Math.min(n - 1, 4));
  });

  it("does not ignite a trail separated by a gap", () => {
    const { sys } = makeSys();
    sys.trailLineStart("gasoline", ...Object.values(aimAt(0, 0, 0)) as [Vec3, Vec3], false);
    sys.trailLinePreview("gasoline", ...Object.values(aimAt(1, 0, 0)) as [Vec3, Vec3], false);
    sys.trailLine("gasoline");
    sys.trailLineStart("gasoline", ...Object.values(aimAt(4, 0, 0)) as [Vec3, Vec3], false);
    sys.trailLinePreview("gasoline", ...Object.values(aimAt(5, 0, 0)) as [Vec3, Vec3], false);
    sys.trailLine("gasoline");

    sys.igniteNear(0, 0, 0, 0.5, true);
    tickN(sys, 120);
    // The far trail (3m gap) must never catch — propagation is adjacency only.
    const burning: number[] = [];
    for (const e of (sys as unknown as { cells: Map<number, { x: number; state: number }> }).cells.values()) {
      if (e.state === 1 || e.state === 2) burning.push(e.x);
    }
    expect(Math.max(...burning)).toBeLessThan(2);
  });

  it("a dusted gunpowder spot burns without detonating", () => {
    const { host, sys } = makeSys();
    // A few pour ticks on one spot — a fat fuse blob, not a real pile
    // (heap total stays under pileAt).
    for (let i = 0; i < 8; i++) {
      sys.pourAim("gunpowder", ...Object.values(aimAt(0, 0, 0)) as [Vec3, Vec3], true);
    }
    sys.igniteNear(0, 0, 0, 0.5, true);
    tickN(sys, 3);
    expect(host.explosions.length).toBe(0);
    expect(sys.burningCount()).toBeGreaterThanOrEqual(1);
  });

  it("gunpowder pile detonates instead of slow-burning", () => {
    const { host, sys } = makeSys();
    // Pour repeatedly on one spot to build a real pile (cellCap=16,
    // detonation needs a local heap total ≥ pileAt=12).
    for (let i = 0; i < 14; i++) {
      sys.pourAim("gunpowder", ...Object.values(aimAt(0, 0, 0)) as [Vec3, Vec3], true);
    }
    sys.igniteNear(0, 0, 0, 0.5, true);
    tickN(sys, 3);
    expect(host.explosions.length).toBeGreaterThanOrEqual(1);
    // Blast scales with pile size — a 14-unit heap exceeds the base power.
    expect(host.explosions[0].power).toBeGreaterThanOrEqual(POWDER_KINDS.gunpowder.pileBlastPower);
  });

  it("gunpowder line zips to a pile and detonates it", () => {
    const { host, sys } = makeSys();
    // Line from x=0 to x=2, pile at x=0.
    sys.trailLineStart("gunpowder", ...Object.values(aimAt(0, 0, 0)) as [Vec3, Vec3], false);
    sys.trailLinePreview("gunpowder", ...Object.values(aimAt(2, 0, 0)) as [Vec3, Vec3], false);
    sys.trailLine("gunpowder");
    for (let i = 0; i < 14; i++) {
      sys.pourAim("gunpowder", ...Object.values(aimAt(0, 0, 0)) as [Vec3, Vec3], true);
    }
    // Ignite the far end.
    sys.igniteNear(2, 0, 0, 0.5, true);
    tickN(sys, 60);
    expect(host.explosions.length).toBeGreaterThanOrEqual(1);
  });

  it("burning cells ignite nearby flammable props", () => {
    const { host, sys } = makeSys();
    host.props.set(5, { pos: [0.2, 0.4, 0], rot: [0, 0, 0, 1] });
    sys.trailLineStart("gasoline", ...Object.values(aimAt(0, 0, 0)) as [Vec3, Vec3], false);
    sys.trailLinePreview("gasoline", ...Object.values(aimAt(1, 0, 0)) as [Vec3, Vec3], false);
    sys.trailLine("gasoline");
    sys.igniteNear(0, 0, 0, 0.5, true);
    tickN(sys, 30);
    expect(host.ignitedProps).toContain(5);
  });

  it("amberstone never burns", () => {
    const { sys } = makeSys();
    sys.trailLineStart("amberstone", ...Object.values(aimAt(0, 0, 0)) as [Vec3, Vec3], false);
    sys.trailLinePreview("amberstone", ...Object.values(aimAt(2, 0, 0)) as [Vec3, Vec3], false);
    sys.trailLine("amberstone");
    sys.igniteNear(0, 0, 0, 2.0, true);
    tickN(sys, 30);
    expect(sys.burningCount()).toBe(0);
    expect(sys.cellCount()).toBeGreaterThan(0);
  });
});

// ── Anchoring / prop tops ──────────────────────────────────────────────────

describe("TrailSystem prop anchoring", () => {
  it("cells deposited on a prop top ride its transform", () => {
    const { host, sys } = makeSys();
    host.props.set(7, { pos: [0, 0.5, 0], rot: [0, 0, 0, 1] });
    host.propTop = { entityId: 7, y: 1.0, x0: -0.5, z0: -0.5, x1: 0.5, z1: 0.5 };
    sys.pourAim("gasoline", ...Object.values(aimAt(0.1, 0, 0.1)) as [Vec3, Vec3], false);
    sys.update(1 / 60);
    const d = host.events.filter((e) => e.kind === "trail_delta").pop()!.data as {
      upserts: Array<{ anchorEnt: number; y: number }>;
    };
    expect(d.upserts[0].anchorEnt).toBe(7);
    expect(d.upserts[0].y).toBeGreaterThan(0.9);
    // Move the prop — the cell follows on the next tick.
    host.props.get(7)!.pos = [5, 0.5, 0];
    sys.update(1 / 60);
    const d2 = host.events.filter((e) => e.kind === "trail_delta").pop()!.data as {
      upserts: Array<{ x: number }>;
    };
    expect(d2.upserts.some((u) => Math.abs(u.x - 5.1) < 0.3)).toBe(true);
  });

  it("orphaned cells re-ground when their prop is removed", () => {
    const { host, sys } = makeSys();
    host.props.set(7, { pos: [0, 0.5, 0], rot: [0, 0, 0, 1] });
    host.propTop = { entityId: 7, y: 1.0, x0: -0.5, z0: -0.5, x1: 0.5, z1: 0.5 };
    sys.pourAim("gasoline", ...Object.values(aimAt(0, 0, 0)) as [Vec3, Vec3], false);
    sys.update(1 / 60);
    expect(sys.cellCount()).toBe(1);
    host.props.delete(7);
    host.propTop = null;
    sys.notifyPropRemoved(7);
    sys.update(1 / 60);
    // Cell survives — re-grounded at y≈0.
    expect(sys.cellCount()).toBe(1);
    const d = host.events.filter((e) => e.kind === "trail_delta").pop()!.data as {
      upserts: Array<{ y: number; anchorEnt: number }>;
    };
    expect(d.upserts[0].anchorEnt).toBe(0);
    expect(d.upserts[0].y).toBeLessThan(0.5);
  });
});

// ── Save / load ────────────────────────────────────────────────────────────

describe("TrailSystem save/load", () => {
  it("round-trips cells and fills, remapping anchors", () => {
    const { host, sys } = makeSys();
    host.props.set(7, { pos: [0, 0.5, 0], rot: [0, 0, 0, 1] });
    host.propTop = { entityId: 7, y: 1.0, x0: -0.5, z0: -0.5, x1: 0.5, z1: 0.5 };
    sys.pourAim("gasoline", ...Object.values(aimAt(0, 0, 0)) as [Vec3, Vec3], false);
    host.propTop = null;
    sys.trailLineStart("gunpowder", ...Object.values(aimAt(2, 0, 0)) as [Vec3, Vec3], false);
    sys.trailLinePreview("gunpowder", ...Object.values(aimAt(3, 0, 0)) as [Vec3, Vec3], false);
    sys.trailLine("gunpowder");

    const saved = sys.serialize();
    expect(saved.cells.length).toBeGreaterThan(1);
    const anchored = saved.cells.filter((c) => c.anchorEnt === 7);
    expect(anchored.length).toBe(1);

    const { host: host2, sys: sys2 } = makeSys();
    // The remapped prop exists in the restored world (props respawn first).
    host2.props.set(42, { pos: [0, 0.5, 0], rot: [0, 0, 0, 1] });
    const remap = new Map<number, number>([[7, 42]]);
    sys2.restore(saved, remap);
    expect(sys2.cellCount()).toBe(saved.cells.length);
    const wire = (sys2 as unknown as { cells: Map<number, { anchorEnt: number }> }).cells;
    expect([...wire.values()].filter((c) => c.anchorEnt === 42).length).toBe(1);
  });

  it("does not lift cells — save/restore round-trips preserve exact y", () => {
    const { sys } = makeSys();
    sys.pourAim("gasoline", ...Object.values(aimAt(0, 0, 0)) as [Vec3, Vec3], false);
    sys.pourAim("gasoline", ...Object.values(aimAt(1, 0, 0)) as [Vec3, Vec3], false);
    const saved = sys.serialize();
    const ys = saved.cells.map((c) => c.y).sort();

    // Repeated save→restore cycles must be idempotent — the saved y already
    // includes the surface lift, so re-applying it would ratchet cells
    // upward every cycle.
    const { sys: sys2 } = makeSys();
    sys2.restore(saved);
    const saved2 = sys2.serialize();
    expect(saved2.cells.map((c) => c.y).sort()).toEqual(ys);

    const { sys: sys3 } = makeSys();
    sys3.restore(saved2);
    expect(sys3.serialize().cells.map((c) => c.y).sort()).toEqual(ys);
  });
});
