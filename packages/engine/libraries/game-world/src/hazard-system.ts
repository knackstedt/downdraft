// ============================================================================
// HazardSystem — sim-side liquid volumes, fire, explosions, electrocution.
//
// One system owns all four because they interlock: liquids extinguish fire and
// lava ignites it, explosions electrify conductive liquids, and electrified
// liquids shock everything submerged in them. Runs inside the sim worker once
// per tick after the physics step; prop positions come from the SAB (always
// the last synced pose — one tick stale at worst, which is fine for
// meter-scale volumes).
// ============================================================================

import type { PhysicsBody, RngFn } from "@downdraft/engine";
import type { UniversalPhysicsAPI } from "@downdraft/engine/libraries/physics-rapier";
import {
    floorYAt, inFootprint, LIQUID_KINDS, liquidKind,
    type LiquidBodyDef, type LiquidBodyShape, type LiquidKindDef, type LiquidKindId,
} from "./liquids";
import { buildSurfaceGrid } from "./pool-geometry";
import type { DeathDetail } from "./types";
import { WaveGrid } from "./wave-grid";

const GRAVITY = 9.8;

// ── Structural view of a prop the hazard system needs (PropRecord in
// sim-worker-web satisfies this without an import cycle). ────────────────────
export interface HazardProp {
  body: PhysicsBody;
  slotIdx: number;
  shape: "box" | "sphere";
  halfExtents: [number, number, number];
  radius: number;
  mass: number;
  hp?: number;
  /** 0..1 — 0 inert, <0.3 fire-resistant, ~0.5 steady burn, >0.7 flash paper. */
  flammability?: number;
  /** Detonation power when destroyed / burned out (0/undefined = inert). */
  explosive?: number;
  /** True while a fireWeapon incendiary — explodes into fire on impact. */
  incendiary?: boolean;
  /** Live burn state — present iff the prop is on fire. */
  burn?: BurnState;
  /** Indices into hazards.bodies of the liquids currently containing it. */
  inLiquids: Set<number>;
}

export interface BurnState {
  /** 0..1 — ramps up after ignition; drives damage + renderer flame size. */
  intensity: number;
  /** Seconds spent burning — indestructible props self-extinguish, explosive
   *  props use this as their fuse. */
  age: number;
  /** Countdown to the next fire-spread attempt. */
  spreadT: number;
}

/** What the sim must provide for the hazard system to do its work. */
export interface HazardHost {
  api(): UniversalPhysicsAPI | null;
  props(): ReadonlyMap<number, HazardProp>;
  /** Prop position → out[off..off+2] (SAB last synced pose). */
  propPos(rec: HazardProp, out: number[], off?: number): void;
  /** Prop linear velocity → out[off..off+2] (SAB last synced value). */
  propVel(rec: HazardProp, out: number[], off?: number): void;
  /** Write the burn intensity into the entity's SAB slot (BURN data field). */
  setBurnSlot(rec: HazardProp, intensity: number): void;
  /** Set/clear the PropFlags.Burning bit in the entity's flags slot. */
  setBurnFlag(rec: HazardProp, on: boolean): void;
  /** Apply HP damage to a destructible prop; destroys + removes at 0.
   *  Destruction of explosive/incendiary props detonates automatically
   *  (queued by the host — never re-entrant). */
  damageProp(entityId: number, amount: number): void;
  /** Connected players' pids — hazards check each player's capsule against
   *  every liquid body (per-player contact damage + submersion). */
  playerPids(): Iterable<number>;
  /** Damage a player. `detail` rides along to the player_died event when
   *  this damage is the killing blow (drives conditional death quips). */
  damagePlayer(pid: number, amount: number, cause: string, detail?: DeathDetail): void;
  /** Report whether a player's head is under a liquid surface this tick
   *  (drives the sim's air meter → suffocation damage). `kind` is the liquid
   *  the head is under, null when not submerged. */
  setHeadUnder(pid: number, under: boolean, kind: LiquidKindId | null): void;
  /** Report whether a player is swimming (waist-deep contact) — replicated
   *  for remote-avatar animation. */
  setSwimming(pid: number, swimming: boolean): void;
  /** Player feet position + capsule height (for submersion fraction). */
  playerFeet(pid: number): readonly [number, number, number];
  playerHeight(pid: number): number;
  /** Bridge to the trail system: explosions and burning props ignite nearby
   *  powder/gasoline cells. */
  igniteTrailsAt(x: number, y: number, z: number, radius: number): void;
  emit(kind: string, data: Record<string, unknown>): void;
}

interface LiquidRuntime {
  def: LiquidBodyDef;
  kind: LiquidKindDef;
  /** Remaining shock energy (decays). >0 → electrified. */
  charge: number;
  /** entityIds submerged as of last tick (transition detection). */
  submerged: Set<number>;
  /** Player pids submerged last tick. */
  playerIn: Set<number>;
  /** Surface waves ("sim"-mode bodies only) — mirrors the renderer's grid so
   *  floating props ride the same waves that are drawn. Null for "fake" mode
   *  (viscous kinds don't ripple anyway). */
  wave: WaveGrid | null;
  /** Accumulator for the ~30Hz wave step. */
  waveT: number;
  /** World rect the wave grid covers — maps (x,z) → (u,v) for sampling. */
  rect: readonly [number, number, number, number] | null;
}

// ── Tuning ──
const BURN_RAMP = 1.1;            // intensity/sec scaling (× flammability)
const BURN_DPS = 14;              // hp/sec at intensity=1 (× flammability)
const BURN_SPREAD_RADIUS = 2.2;   // m — fire jumps to nearby flammable props
const BURN_SPREAD_T = 0.35;       // s between spread attempts
const EXPLODE_DEFAULT_RADIUS = 6;
const EXPLODE_DEFAULT_POWER = 14;
const SHOCK_DPS = 40;             // hp/sec at charge=1
const CHARGE_DECAY = 2.2;         // exp decay rate → ~1.5s visible tail
// Arc shock: an electrified body also zaps players just above its surface or
// leaning over the rim — the "out of water" electrocution.
const SHOCK_ARC_DPS = 18;         // hp/sec at charge=1 (weaker than submerged)
const SHOCK_ARC_HEIGHT = 0.9;     // feet above surface still in arc range
const SHOCK_ARC_RANGE = 1.0;      // horizontal overshoot past the footprint

/** Damage cause for a liquid — lava and acid get dedicated causes (separate
 *  death-quip pools); anything else damaging is the generic "liquid". */
function liquidDamageCause(kind: LiquidKindDef): "lava" | "acid" | "liquid" {
  return kind.id === "lava" || kind.id === "acid" ? kind.id : "liquid";
}

/** Distance (m) from (x,z) to the footprint boundary — 0 inside. Mirrors
 *  inFootprint/edgeDistAt so the arc-shock check reaches just past the rim. */
function distOutsideFootprint(sh: LiquidBodyShape, x: number, z: number): number {
  if (sh.shape === "basin") {
    const dx = Math.max(sh.x0 - x, 0, x - sh.x1);
    const dz = Math.max(sh.z0 - z, 0, z - sh.z1);
    return Math.hypot(dx, dz);
  }
  return Math.max(0, Math.hypot(x - sh.cx, z - sh.cz) - sh.radius);
}
const BUOY_ACCEL_CAP = 4;         // max upward accel from buoyancy (× g) —
                                  // prop masses are toy-scale, so uncapped
                                  // displacement launches light props to orbit

export class HazardSystem {
  bodies: LiquidRuntime[];
  /** Δv this system applied via impulses since the last physics step, per
   *  entityId (buoyancy + drag). updatePropDamage subtracts this from the
   *  measured per-tick velocity change so liquid forces don't read as
   *  collision impacts. Rewritten at the top of every update(). */
  readonly appliedDv = new Map<number, [number, number, number]>();
  private pendingExplosions: Array<{ x: number; y: number; z: number; radius: number; power: number; incendiary: boolean }> = [];
  private draining = false;
  private _posScratch: number[] = [];
  private _tmpP: number[] = [0, 0, 0];
  private rng: RngFn;

  constructor(private host: HazardHost, defs: LiquidBodyDef[], rng: RngFn = Math.random) {
    this.rng = rng;
    this.bodies = defs.map((def) => {
      // Same grid resolution as the renderer (buildSurfaceGrid(48, 40)) so
      // deposits land on matching cells.
      const grid = def.mode === "sim" ? buildSurfaceGrid(def.shape, 48, 40) : null;
      return {
        def, kind: liquidKind(def.kind), charge: 0, submerged: new Set(), playerIn: new Set(),
        wave: grid ? new WaveGrid(grid.nx, grid.nz, grid.mask, liquidKind(def.kind).rippleDamping) : null,
        waveT: 0,
        rect: grid?.rect ?? null,
      };
    });
  }

  /** Local wave height under a world point, or 0 for flat/fake-mode bodies. */
  private waveHeight(body: LiquidRuntime, x: number, z: number): number {
    if (!body.wave || !body.rect) return 0;
    const r = body.rect;
    const u = (x - r[0]) / (r[2] - r[0]), v = (z - r[1]) / (r[3] - r[1]);
    return body.wave.sample(u, v);
  }

  /** Emit a splash event AND deposit the matching wave impulse — the renderer
   *  does the same deposit when the event arrives, so both grids evolve
   *  together and props visibly ride the drawn ripples. */
  private splash(body: LiquidRuntime, data: Record<string, unknown>): void {
    this.host.emit("liquid_splash", data);
    if (body.wave && body.rect) {
      const speed = (data.speed as number) ?? 0;
      const r = body.rect;
      const u = ((data.x as number) - r[0]) / (r[2] - r[0]);
      const v = ((data.z as number) - r[1]) / (r[3] - r[1]);
      body.wave.disturb(u, v, Math.min(0.35, 0.02 + speed * 0.03), 0.03 + speed * 0.006);
    }
  }

  /** Impact-damage multiplier for a prop currently touching liquid — fluids
   *  absorb impact energy; thicker kinds cushion more (tar ≈ near-solid,
   *  water ≈ half). 1 = no cushioning (not in any liquid). */
  impactCushion(entityId: number): number {
    const rec = this.host.props().get(entityId);
    if (!rec || rec.inLiquids.size === 0) return 1;
    let best = 1;
    rec.inLiquids.forEach((bi) => {
      const k = this.bodies[bi]?.kind;
      if (k) best = Math.min(best, 1 / (1 + k.viscosity * 0.55));
    });
    return best;
  }

  /** Drop a removed entity from every body's submerged set. */
  notifyRemoved(entityId: number): void {
    for (let i = 0; i < this.bodies.length; i++) this.bodies[i].submerged.delete(entityId);
  }

  /** Drop all submerged tracking (clearProps). */
  notifyCleared(): void {
    for (let i = 0; i < this.bodies.length; i++) this.bodies[i].submerged.clear();
  }

  // ── Per-tick update (called after the physics step + readback) ──────────
  update(dt: number): void {
    this.appliedDv.clear();
    this.drainExplosions();
    this.draining = true;
    try {
      this.updateLiquids(dt);
      this.updateFire(dt);
    } finally {
      this.draining = false;
    }
    this.drainExplosions();
  }

  // ── Liquids: containment, buoyancy, drag, damage, shock, extinguish ──────
  private updateLiquids(dt: number): void {
    const api = this.host.api();
    if (!api) return;

    // Decay electrification + advance surface waves (~30Hz, matching the
    // renderer's step rate so both grids evolve at the same speed).
    for (let bi = 0; bi < this.bodies.length; bi++) {
      const b = this.bodies[bi];
      if (b.charge > 0) b.charge *= Math.exp(-CHARGE_DECAY * dt);
      if (b.charge < 0.02) b.charge = 0;
      if (b.wave) {
        b.waveT += dt;
        if (b.waveT >= 1 / 30) { b.wave.step(); b.waveT %= 1 / 30; }
      }
    }

    const p: number[] = [0, 0, 0];
    const v: number[] = [0, 0, 0];
    for (const [entityId, rec] of this.host.props()) {
      this.host.propPos(rec, p);
      this.host.propVel(rec, v);
      const halfH = rec.shape === "sphere" ? rec.radius : rec.halfExtents[1];
      const nowIn = new Set<number>();

      for (let bi = 0; bi < this.bodies.length; bi++) {
        const body = this.bodies[bi];
        const sh = body.def.shape;
        if (!inFootprint(sh, p[0], p[2])) continue;
        const surfaceY = sh.surfaceY;
        // Submerged fraction of the prop's vertical extent — measured against
        // the flat surface for membership (a bobbing prop must not flap
        // in/out of `submerged` and re-fire splashes), but against the wave
        // surface for the forces below so floating props ride ripples.
        const bottom = p[1] - halfH;
        const fracFlat = Math.min(1, Math.max(0, (surfaceY - bottom) / (2 * halfH)));
        if (fracFlat <= 0) continue;
        nowIn.add(bi);
        const kind = body.kind;
        const frac = Math.min(1, Math.max(0,
          (surfaceY + this.waveHeight(body, p[0], p[2]) - bottom) / (2 * halfH)));

        // Buoyancy: F = rho_liquid × V_sub × g. Volume approximated from the
        // collider dims (box: 8·hx·hy·hz, sphere: 4/3·π·r³). The force is
        // capped at BUOY_ACCEL_CAP × weight — toy prop masses make the raw
        // displacement force astronomical (a 1m³ 1kg prop in water gets
        // ~+150 m/s/tick), which launched physgun-dunked props skyward.
        // The cap also scales by submersion: buoyancy must taper toward zero
        // as the prop breaks the surface — an unscaled cap keeps pushing at
        // 4g until the prop is fully airborne, which is what made dropped
        // props pop out of the pool and bounce repeatedly.
        const volume = rec.shape === "sphere"
          ? (4 / 3) * Math.PI * rec.radius ** 3
          : 8 * rec.halfExtents[0] * rec.halfExtents[1] * rec.halfExtents[2];
        const fBuoy = Math.min(
          kind.density * volume * frac * GRAVITY,
          rec.mass * GRAVITY * BUOY_ACCEL_CAP * frac,
        );
        api.applyImpulse(rec.body, [0, fBuoy * dt, 0]);
        if (frac < 1) api.wakeUp(rec.body);

        // Track hazard-applied Δv so impact-damage detection doesn't read
        // liquid forces as a collision.
        let dv = this.appliedDv.get(entityId);
        if (!dv) { dv = [0, 0, 0]; this.appliedDv.set(entityId, dv); }
        dv[1] += (fBuoy * dt) / rec.mass;

        // Drag: impulse opposing velocity, scaled by viscosity × submersion.
        // Speed-dependent (quadratic-ish) term added so high-speed entries
        // decelerate hard — a pool should visibly cushion a fast fall.
        const speed = Math.hypot(v[0], v[1], v[2]);
        const dragK = Math.min(0.9, kind.viscosity * frac * dt * (1 + speed * 0.3));
        if (dragK > 0.001) {
          // Vertical drag is asymmetric: rising while partially submerged
          // (i.e. exiting the surface) gets boosted damping so buoyant props
          // settle instead of porpoising; sinking keeps a reduced term so
          // dense props still submerge in thin liquids.
          const vyK = v[1] > 0 && frac < 1
            ? Math.min(0.95, dragK * (1 + (1 - frac) * 4))
            : dragK * 0.6;
          api.applyImpulse(rec.body, [
            -v[0] * rec.mass * dragK,
            -v[1] * rec.mass * vyK,
            -v[2] * rec.mass * dragK,
          ]);
          dv[0] -= v[0] * dragK;
          dv[1] -= v[1] * vyK;
          dv[2] -= v[2] * dragK;
        }

        // Splash transitions.
        if (!body.submerged.has(entityId)) {
          const speed = Math.hypot(v[0], v[1], v[2]);
          this.splash(body, {
            bodyId: body.def.id, kind: kind.id, enter: 1,
            x: p[0], y: surfaceY, z: p[2], speed,
          });
        }

        // Kind effects.
        if (kind.damagePerSecond > 0 && rec.hp !== undefined) {
          this.host.damageProp(entityId, kind.damagePerSecond * frac * dt);
        }
        if (kind.ignites) this.ignite(entityId);
        if (kind.extinguishes && rec.burn) this.extinguish(entityId, body, p);
        if (body.charge > 0 && rec.hp !== undefined) {
          this.host.damageProp(entityId, SHOCK_DPS * body.charge * frac * dt);
        }
      }

      // Exit transitions (was submerged, now not).
      rec.inLiquids.forEach((bi) => {
        if (nowIn.has(bi)) return;
        const body = this.bodies[bi];
        const speed = Math.hypot(v[0], v[1], v[2]);
        this.splash(body, {
          bodyId: body.def.id, kind: body.kind.id, enter: 0,
          x: p[0], y: body.def.shape.surfaceY, z: p[2], speed,
        });
      });
      rec.inLiquids = nowIn;
      for (const [bi, body] of this.bodies.entries()) {
        if (nowIn.has(bi)) body.submerged.add(entityId);
        else body.submerged.delete(entityId);
      }
    }

    // ── Players ──
    // Each connected player's capsule is checked against every liquid body
    // for contact damage, splash transitions, shock, and head-submersion
    // (air meter / suffocation). Waist-depth contact also sets the swim flag
    // replicated to remote avatars.
    for (const pid of this.host.playerPids()) {
      const feet = this.host.playerFeet(pid);
      const ph = this.host.playerHeight(pid);
      let headUnder: LiquidKindId | null = null;
      let swimming = false;
      for (let bi = 0; bi < this.bodies.length; bi++) {
        const body = this.bodies[bi];
        const sh = body.def.shape;
        const inFp = inFootprint(sh, feet[0], feet[2]);
        const surfaceY = sh.surfaceY;
        const headY = feet[1] + ph;
        const frac = inFp ? Math.min(1, Math.max(0, (surfaceY - feet[1]) / ph)) : 0;
        const inside = frac > 0;
        if (frac > 0.3) swimming = true;
        if (inside && !body.playerIn.has(pid)) {
          this.splash(body, {
            bodyId: body.def.id, kind: body.kind.id, enter: 1,
            x: feet[0], y: surfaceY, z: feet[2], speed: 2, player: 1,
          });
        } else if (!inside && body.playerIn.has(pid)) {
          this.splash(body, {
            bodyId: body.def.id, kind: body.kind.id, enter: 0,
            x: feet[0], y: surfaceY, z: feet[2], speed: 1, player: 1,
          });
        }
        if (inside) body.playerIn.add(pid);
        else body.playerIn.delete(pid);
        if (inside) {
          if (headY < surfaceY) headUnder = body.kind.id;
          if (body.kind.damagePerSecond > 0) {
            const cause = liquidDamageCause(body.kind);
            this.host.damagePlayer(pid, body.kind.damagePerSecond * frac * dt, cause, { kind: body.kind.id });
            // Head-under extra for lava: being fully under is much worse.
            if (headY < surfaceY) {
              this.host.damagePlayer(pid, body.kind.damagePerSecond * 0.5 * dt, cause, { kind: body.kind.id, submerged: true });
            }
          }
          if (body.charge > 0) {
            // Shock: full-body zap while the water carries a charge. Head above
            // water only halves it — you're still in the pool.
            this.host.damagePlayer(pid, SHOCK_DPS * body.charge * Math.max(0.4, frac) * dt, "shock", { submerged: headY < surfaceY, kind: body.kind.id });
          }
        } else if (body.charge > 0) {
          // Arc shock: an electrified surface zaps a player hovering just above
          // it or leaning over the rim — no contact required.
          const dy = feet[1] - surfaceY;
          if (dy >= -0.2 && dy <= SHOCK_ARC_HEIGHT && distOutsideFootprint(sh, feet[0], feet[2]) <= SHOCK_ARC_RANGE) {
            this.host.damagePlayer(pid, SHOCK_ARC_DPS * body.charge * dt, "shock_air", { kind: body.kind.id });
          }
        }
      }
      this.host.setHeadUnder(pid, headUnder !== null, headUnder);
      this.host.setSwimming(pid, swimming);
    }
  }

  // ── Fire ─────────────────────────────────────────────────────────────────
  /** Ignite a prop. Respects flammability: 0 = inert. Re-igniting a burning
   *  prop just feeds it. */
  ignite(entityId: number): void {
    const rec = this.host.props().get(entityId);
    if (!rec) return;
    const fl = rec.flammability ?? 0;
    if (fl <= 0.05) return; // fire-resistant / non-flammable
    if (!rec.burn) {
      rec.burn = { intensity: 0.1 + fl * 0.2, age: 0, spreadT: BURN_SPREAD_T };
      this.host.setBurnFlag(rec, true);
    }
  }

  private extinguish(entityId: number, body: LiquidRuntime, pos: readonly number[]): void {
    const rec = this.host.props().get(entityId);
    if (!rec?.burn) return;
    rec.burn = undefined;
    this.host.setBurnFlag(rec, false);
    this.host.setBurnSlot(rec, 0);
    // Steam hiss where it went under.
    this.splash(body, {
      bodyId: body.def.id, kind: body.kind.id, enter: 1, steam: 1,
      x: pos[0], y: body.def.shape.surfaceY, z: pos[2], speed: 0.5,
    });
  }

  private updateFire(dt: number): void {
    // Snapshot burning ids first — damageProp can remove records mid-loop.
    const burning: Array<[number, HazardProp]> = [];
    for (const [id, rec] of this.host.props()) if (rec.burn) burning.push([id, rec]);
    if (burning.length === 0) return;

    // All prop positions for spread checks — flat scratch (no per-tick allocs).
    const props = this.host.props();
    if (this._posScratch.length < props.size * 3) this._posScratch = Array.from({ length: props.size * 3 });
    const all: Array<{ id: number; rec: HazardProp; o: number }> = [];
    let pi = 0;
    for (const [id, rec] of this.host.props()) {
      const o = pi * 3;
      this.host.propPos(rec, this._posScratch, o);
      all.push({ id, rec, o });
      pi++;
    }

    for (let bi = 0; bi < burning.length; bi++) {
      const [entityId, rec] = burning[bi];
      const burn = rec.burn!;
      const fl = rec.flammability ?? 0;
      burn.age += dt;
      // Ramp: flash paper (fl→1) hits full intensity almost instantly; damp
      // props (fl→0.1) smolder. Below ~0.25 the fire struggles and dies.
      burn.intensity = Math.min(1, burn.intensity + dt * BURN_RAMP * (0.3 + fl));
      if (fl < 0.25 && burn.age > 1.5) {
        // Fire-resistant materials self-extinguish after a brief scorch.
        rec.burn = undefined;
        this.host.setBurnFlag(rec, false);
        this.host.setBurnSlot(rec, 0);
        continue;
      }
      this.host.setBurnSlot(rec, burn.intensity);

      // Burn damage scales with flammability — flash paper consumes fast.
      if (rec.hp !== undefined) {
        this.host.damageProp(entityId, burn.intensity * BURN_DPS * (0.4 + fl) * dt);
      }

      // Explosive props detonate once the fire really takes hold — the fuse
      // is shorter for flammable containers.
      if ((rec.explosive ?? 0) > 0 && burn.age > (2.0 - fl) && burn.intensity > 0.5) {
        this.host.damageProp(entityId, 1e9); // destroys → detonation queues
        continue;
      }

      // Indestructible props burn cosmetically then self-extinguish.
      if (rec.hp === undefined && (rec.explosive ?? 0) <= 0) {
        const maxAge = 3 + (1 - fl) * 6;
        if (burn.age > maxAge) {
          rec.burn = undefined;
          this.host.setBurnFlag(rec, false);
          this.host.setBurnSlot(rec, 0);
          continue;
        }
      }

      // Spread to nearby flammable props.
      burn.spreadT -= dt;
      if (burn.spreadT <= 0 && burn.intensity > 0.4) {
        burn.spreadT = BURN_SPREAD_T;
        const p: number[] = [0, 0, 0];
        this.host.propPos(rec, p);
        const rr = BURN_SPREAD_RADIUS * (0.5 + Math.max(rec.halfExtents[0], rec.halfExtents[1], rec.halfExtents[2], rec.radius));
        for (let ai = 0; ai < all.length; ai++) {
          const { id: oid, rec: orec, o } = all[ai];
          if (oid === entityId || orec.burn || (orec.flammability ?? 0) <= 0.05) continue;
          const dx = this._posScratch[o] - p[0], dy = this._posScratch[o + 1] - p[1], dz = this._posScratch[o + 2] - p[2];
          if (dx * dx + dy * dy + dz * dz > rr * rr) continue;
          if (this.rng() < orec.flammability! * 0.55) this.ignite(oid);
        }
        // A burning prop also lights powder poured on/around it (trail cells
        // anchored to the prop surface, or trails underneath it).
        this.host.igniteTrailsAt(p[0], p[1], p[2], rr);
      }
    }
  }

  // ── Explosions ────────────────────────────────────────────────────────────
  /** Detonate at (x,y,z). Props get radial impulses + damage + ignition,
   *  the player takes falloff damage, and liquids get a splash (+ charge if
   *  conductive). Chain detonations are queued, never recursive. */
  explode(
    x: number, y: number, z: number,
    radius: number = EXPLODE_DEFAULT_RADIUS,
    power: number = EXPLODE_DEFAULT_POWER,
    incendiary = false,
  ): void {
    this.pendingExplosions.push({ x, y, z, radius, power, incendiary });
    if (!this.draining) this.drainExplosions();
  }

  private drainExplosions(): void {
    while (this.pendingExplosions.length > 0) {
      const e = this.pendingExplosions.shift()!;
      this.detonate(e.x, e.y, e.z, e.radius, e.power, e.incendiary);
    }
  }

  private detonate(x: number, y: number, z: number, radius: number, power: number, incendiary: boolean): void {
    const api = this.host.api();
    this.host.emit("explosion", { x, y, z, radius, power });
    const r2 = radius * radius;

    const p = this._tmpP;
    for (const [entityId, rec] of this.host.props()) {
      this.host.propPos(rec, p);
      const dx = p[0] - x, dy = p[1] - y, dz = p[2] - z;
      const d2 = dx * dx + dy * dy + dz * dz;
      if (d2 > r2 || d2 < 1e-6) continue;
      const d = Math.sqrt(d2);
      const falloff = Math.pow(1 - d / radius, 1.4);
      if (falloff <= 0) continue;
      if (api) {
        // Radial shove + upward bias so things loft rather than slide.
        const imp = power * falloff * rec.mass * 0.55;
        api.applyImpulse(rec.body, [
          (dx / d) * imp,
          (dy / d + 0.55) * imp,
          (dz / d) * imp,
        ]);
        // Track the Δv so impact-damage detection doesn't double-count the
        // blast shove as a collision (explosion damage is applied below).
        let dv = this.appliedDv.get(entityId);
        if (!dv) { dv = [0, 0, 0]; this.appliedDv.set(entityId, dv); }
        dv[0] += (dx / d) * imp / rec.mass;
        dv[1] += (dy / d + 0.55) * imp / rec.mass;
        dv[2] += (dz / d) * imp / rec.mass;
      }
      if (rec.hp !== undefined) {
        this.host.damageProp(entityId, power * 7 * falloff);
      }
      if (rec.flammability && falloff > (incendiary ? 0.12 : 0.28)) {
        this.ignite(entityId);
      }
    }

    // Player blast damage — every player in radius takes falloff damage.
    for (const pid of this.host.playerPids()) {
      const feet = this.host.playerFeet(pid);
      const pdx = feet[0] - x, pdy = feet[1] + 1 - y, pdz = feet[2] - z;
      const pd = Math.hypot(pdx, pdy, pdz);
      if (pd < radius) {
        const falloff = Math.pow(1 - pd / radius, 1.3);
        this.host.damagePlayer(pid, power * 8 * falloff, "explosion", { power });
      }
    }

    // Liquid interaction: big splash inside a body; conductive liquids carry
    // the blast's energy as a lingering charge (electrocution).
    for (let bi = 0; bi < this.bodies.length; bi++) {
      const body = this.bodies[bi];
      const sh = body.def.shape;
      if (!inFootprint(sh, x, z)) continue;
      if (y > sh.surfaceY + 1.5) continue;
      this.splash(body, {
        bodyId: body.def.id, kind: body.kind.id, enter: 1,
        x, y: sh.surfaceY, z, speed: power,
      });
      if (body.kind.conductivity > 0.15) {
        this.electrify(bi, power * 0.09 * body.kind.conductivity);
      }
    }

    // Powder trails / gasoline cells caught in the blast catch fire.
    this.host.igniteTrailsAt(x, y, z, radius);
  }

  // ── Electrocution ─────────────────────────────────────────────────────────
  /** Charge a liquid body — everything submerged takes shock damage while the
   *  charge decays. Only meaningful on conductive kinds (checked by caller OR
   *  clamped here). */
  electrify(bodyIdx: number, energy: number): void {
    const body = this.bodies[bodyIdx];
    if (!body || body.kind.conductivity <= 0.05) return;
    const was = body.charge;
    body.charge = Math.min(1.5, body.charge + energy);
    if (was <= 0.02 && body.charge > 0.02) {
      this.host.emit("liquid_electrified", {
        bodyId: body.def.id, kind: body.kind.id, charge: body.charge,
      });
    }
  }

  electrifyById(bodyId: string, energy: number): void {
    const i = this.bodies.findIndex((b) => b.def.id === bodyId);
    if (i >= 0) this.electrify(i, energy);
  }

  /** Change a body's liquid kind at runtime (pool of lava!). */
  setKind(bodyId: string, kindId: LiquidKindId): void {
    const body = this.bodies.find((b) => b.def.id === bodyId);
    if (!body || !LIQUID_KINDS[kindId]) return;
    body.kind = LIQUID_KINDS[kindId];
    if (body.wave) body.wave.damping = body.kind.rippleDamping;
    body.charge = 0;
    this.host.emit("liquid_kind_changed", { bodyId, kind: kindId });
  }

  /**
   * Liquid surface under a world point — used by the trail system to decide
   * whether a deposit should float (gasoline) or fizzle (powders). Returns
   * null outside every footprint or when the point is above the surface.
   * Reflects runtime kind overrides (a lava pool doesn't extinguish).
   */
  liquidSurfaceAt(x: number, y: number, z: number): { surfaceY: number; extinguishes: boolean; bodyId: string } | null {
    for (let i = 0; i < this.bodies.length; i++) {
      const b = this.bodies[i];
      const sh = b.def.shape;
      if (!inFootprint(sh, x, z)) continue;
      // Above the surface (more than a skim) → no interaction.
      if (y > sh.surfaceY + 0.5) continue;
      // Below the basin floor isn't reachable either — skip.
      if (y < floorYAt(sh, x, z) - 0.5) continue;
      return { surfaceY: sh.surfaceY, extinguishes: b.kind.extinguishes, bodyId: b.def.id };
    }
    return null;
  }

  /** Current kinds per body — for save-state round-trips. */
  kindOverrides(): Record<string, LiquidKindId> {
    const out: Record<string, LiquidKindId> = {};
    for (let i = 0; i < this.bodies.length; i++) out[this.bodies[i].def.id] = this.bodies[i].kind.id;
    return out;
  }
}

