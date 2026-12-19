// ============================================================================
// ImpactSystem — standardized prop durability, impact damage, jelly squish,
// and permanent-deformation impact detection.
//
// The system is deliberately physics-backend agnostic. The host feeds it a
// per-tick post-step velocity list and (optionally) contact manifolds, while
// owning body removal, SAB writes, debris spawning, and explosive payload
// behavior. Detection mirrors the proven sandbox approach:
//   • HP damage uses velocity-change magnitude, so contact extraction need
//     not be enabled just for destructibility.
//   • Squish/deformation use contact manifolds plus the previous post-step
//     velocity snapshot, because they need contact position/direction.
//   • User/force-driven velocity changes can be excluded or corrected so a
//     physgun grab, teleport, or buoyancy impulse does not read as a crash.
// ============================================================================

import type { PropDeformedData, Quat, Vec3 } from "./types";

export interface ImpactEntityDesc {
  entityId: number;
  /** kg — heavier props carry more energy into a stop. */
  mass: number;
  /** Current HP. Omit/undefined for indestructible. */
  hp?: number;
  /** Maximum HP/strength (defaults to initial hp). */
  maxHp?: number;
  /** Per-prop jelly deformation. */
  squishy?: boolean;
  /** Per-prop permanent mesh deformation. */
  deformable?: boolean;
}

export interface ImpactContactEntity { index: number }
export interface ImpactContactManifold {
  entityA: ImpactContactEntity;
  entityB: ImpactContactEntity;
  normal: Vec3;
  points: Vec3[];
}

export interface SquishSample {
  entityId: number;
  amount: number;
  /** Signed axis code ±1=x, ±2=y, ±3=z. */
  axisCode: number;
}

export interface ImpactSystemHooks {
  /** Current rotation for converting world contact normals into prop-local
   *  squish axes. Return null when unavailable/destroyed. */
  getRotation(entityId: number): Quat | null;
  /** Persist the animated squish display value (usually two SAB floats). */
  writeSquish(sample: SquishSample): void;
  /** Persist surviving HP (usually ENT.HEALTH). */
  writeHp(entityId: number, hp: number, maxHp: number): void;
  /** HP reached zero. The hook must remove/destroy the body; ImpactSystem
   *  drops its own state immediately after this call. */
  destroy(entityId: number): void;
  /** Renderer/event sink for permanent dent events. */
  emitDeformed(data: PropDeformedData): void;
  /** Optional impact-damage multiplier, e.g. liquid cushioning. Default 1. */
  impactCushion?(entityId: number): number;
  /** Optional externally-applied Δv since the velocity snapshot (buoyancy,
   *  explosion blast, etc.) to subtract from measured collision Δv. */
  externalDv?(entityId: number): Vec3 | null;
  /** Optional immunity predicate (held/grabbed bodies, script-driven bodies). */
  isVelocityDriven?(entityId: number): boolean;
  /** Optional global squish switch (the reference "Squishy" world mode). */
  squishAll?(): boolean;
}

export interface ImpactSystemConfig {
  impactMinDv: number;
  impactGain: number;
  deformMinImpact: number;
  deformCooldown: number;
  squishMinImpact: number;
  squishImpulseGain: number;
  squishMax: number;
  squishStiffness: number;
  squishDamping: number;
}

export const DEFAULT_IMPACT_CONFIG: ImpactSystemConfig = {
  impactMinDv: 6.0,
  impactGain: 6.0,
  deformMinImpact: 6.0,
  deformCooldown: 0.3,
  squishMinImpact: 1.5,
  squishImpulseGain: 1.2,
  squishMax: 0.4,
  squishStiffness: 200,
  squishDamping: 8,
};

interface TrackedEntity {
  entityId: number;
  mass: number;
  hp?: number;
  maxHp?: number;
  squishy: boolean;
  deformable: boolean;
}

interface SquishState {
  amount: number;
  velocity: number;
  axis: number;
  dir: number;
}

/** Velocity tuple consumed after physics stepping. */
export interface ImpactVelocitySample {
  entityId: number;
  velocity: Vec3;
}

export class ImpactSystem {
  readonly config: ImpactSystemConfig;
  private entities = new Map<number, TrackedEntity>();
  private prevVelocities = new Map<number, Vec3>();
  private noDamageThisTick = new Set<number>();
  private squishStates = new Map<number, SquishState>();
  private deformCooldowns = new Map<number, number>();

  constructor(private hooks: ImpactSystemHooks, config: Partial<ImpactSystemConfig> = {}) {
    this.config = { ...DEFAULT_IMPACT_CONFIG, ...config };
  }

  add(desc: ImpactEntityDesc): void {
    const hp = typeof desc.hp === "number" && Number.isFinite(desc.hp) && desc.hp > 0 ? desc.hp : undefined;
    this.entities.set(desc.entityId, {
      entityId: desc.entityId,
      mass: Math.max(0.0001, desc.mass),
      hp,
      maxHp: desc.maxHp ?? hp,
      squishy: desc.squishy === true,
      deformable: desc.deformable === true,
    });
    // Spawning/settling is user-driven, not an impact.
    this.markNoDamage(desc.entityId);
  }

  remove(entityId: number): void {
    this.entities.delete(entityId);
    this.prevVelocities.delete(entityId);
    this.noDamageThisTick.delete(entityId);
    this.squishStates.delete(entityId);
    this.deformCooldowns.delete(entityId);
  }

  clear(): void {
    this.entities.clear();
    this.prevVelocities.clear();
    this.noDamageThisTick.clear();
    this.squishStates.clear();
    this.deformCooldowns.clear();
  }

  has(entityId: number): boolean { return this.entities.has(entityId); }
  hp(entityId: number): number | undefined { return this.entities.get(entityId)?.hp; }
  maxHp(entityId: number): number | undefined { return this.entities.get(entityId)?.maxHp; }

  setHp(entityId: number, hp: number): void {
    const e = this.entities.get(entityId);
    if (!e || e.hp === undefined) return;
    e.hp = Math.max(0, Math.min(e.maxHp ?? hp, hp));
    this.hooks.writeHp(entityId, e.hp, e.maxHp ?? e.hp);
  }

  /** Mark a velocity change as user/script-driven for this tick. */
  markNoDamage(entityId: number): void { this.noDamageThisTick.add(entityId); }

  /** Reset the velocity snapshot after a teleport/portal transit. */
  resetVelocitySnapshot(entityId: number, velocity: Vec3): void {
    this.prevVelocities.set(entityId, [...velocity]);
    this.markNoDamage(entityId);
  }

  /** Sleeping bodies have zero velocity; avoid stale pre-sleep snapshots. */
  zeroVelocitySnapshot(entityId: number): void {
    const pv = this.prevVelocities.get(entityId);
    if (pv) { pv[0] = 0; pv[1] = 0; pv[2] = 0; }
  }

  /** True when a velocity snapshot is required for squish, deformation, or HP. */
  needsVelocitySnapshot(): boolean {
    let hp = false, deform = false, squishy = false;
    this.entities.forEach((e) => {
      hp ||= e.hp !== undefined;
      deform ||= e.deformable;
      squishy ||= e.squishy;
    });
    return hp || deform || squishy || this.hooks.squishAll?.() === true;
  }

  /** True when contact extraction is needed (squish or permanent deformation).
   *  HP destruction intentionally does not require expensive manifolds. */
  needsContacts(): boolean {
    if (this.hooks.squishAll?.() === true) return true;
    let needed = false;
    this.entities.forEach((e) => { needed ||= e.squishy || e.deformable; });
    return needed;
  }

  /** Advance squish springs and deformation cooldowns. Call once per tick. */
  update(dt: number): void {
    if (this.squishStates.size > 0) {
      const entries = Array.from(this.squishStates.entries());
      for (let i = 0; i < entries.length; i++) {
        const [entityId, state] = entries[i];
        state.velocity += (-this.config.squishStiffness * state.amount - this.config.squishDamping * state.velocity) * dt;
        state.amount += state.velocity * dt;
        if (state.amount > this.config.squishMax) {
          state.amount = this.config.squishMax;
          if (state.velocity > 0) state.velocity = 0;
        }
        if (Math.abs(state.amount) < 0.005 && Math.abs(state.velocity) < 0.05) {
          this.squishStates.delete(entityId);
          this.hooks.writeSquish({ entityId, amount: 0, axisCode: 0 });
        } else {
          this.hooks.writeSquish({ entityId, amount: state.amount, axisCode: state.dir * (state.axis + 1) });
        }
      }
    }

    const cds = Array.from(this.deformCooldowns.entries());
    for (let i = 0; i < cds.length; i++) {
      const [entityId, cd] = cds[i];
      if (cd <= dt) this.deformCooldowns.delete(entityId);
      else this.deformCooldowns.set(entityId, cd - dt);
    }
  }

  /** Process fresh contact manifolds after the physics step. Contact entity
   *  indices are zero-based slot indices; toolkit entity ids are index+1. */
  processContacts(contacts: ImpactContactManifold[]): void {
    for (let i = 0; i < contacts.length; i++) {
      const m = contacts[i];
      const nx = m.normal[0], ny = m.normal[1], nz = m.normal[2];
      this.applySquishImpact(m.entityA.index + 1, nx, ny, nz, +1);
      this.applySquishImpact(m.entityB.index + 1, nx, ny, nz, -1);
      this.applyDeformImpact(m, nx, ny, nz);
    }
  }

  /** Apply velocity-change impact damage for the supplied post-step samples.
   *  Call after physics stepping and before commitVelocities(). */
  processVelocities(samples: ImpactVelocitySample[]): void {
    for (let i = 0; i < samples.length; i++) {
      const sample = samples[i];
      const e = this.entities.get(sample.entityId);
      if (!e || e.hp === undefined) continue;
      if (this.noDamageThisTick.has(sample.entityId)) continue;
      if (this.hooks.isVelocityDriven?.(sample.entityId) === true) continue;
      const prev = this.prevVelocities.get(sample.entityId);
      if (!prev) continue;
      let dvx = sample.velocity[0] - prev[0];
      let dvy = sample.velocity[1] - prev[1];
      let dvz = sample.velocity[2] - prev[2];
      const external = this.hooks.externalDv?.(sample.entityId);
      if (external) { dvx -= external[0]; dvy -= external[1]; dvz -= external[2]; }
      const dv = Math.sqrt(dvx * dvx + dvy * dvy + dvz * dvz);
      if (dv <= this.config.impactMinDv) continue;
      const massScale = 0.5 + 0.5 * Math.min(Math.sqrt(e.mass) / 3, 2);
      const cushion = this.hooks.impactCushion?.(sample.entityId) ?? 1;
      this.damage(sample.entityId, (dv - this.config.impactMinDv) * this.config.impactGain * massScale * cushion);
    }
  }

  /** Commit post-step velocities as the next tick's baseline. */
  commitVelocities(samples: ImpactVelocitySample[]): void {
    for (let i = 0; i < samples.length; i++) {
      const s = samples[i];
      if (!this.entities.has(s.entityId)) continue;
      const prev = this.prevVelocities.get(s.entityId);
      if (prev) {
        prev[0] = s.velocity[0]; prev[1] = s.velocity[1]; prev[2] = s.velocity[2];
      } else {
        this.prevVelocities.set(s.entityId, [...s.velocity]);
      }
    }
  }

  /** End-of-tick cleanup for one-tick noDamage marks. */
  endTick(): void { this.noDamageThisTick.clear(); }

  /** Single HP-damage entry point. Returns remaining HP, or undefined for an
   *  indestructible/unknown entity. Destruction is delegated to hooks. */
  damage(entityId: number, amount: number): number | undefined {
    const e = this.entities.get(entityId);
    if (!e || e.hp === undefined || amount <= 0) return e?.hp;
    e.hp -= amount;
    if (e.hp > 0) {
      this.hooks.writeHp(entityId, e.hp, e.maxHp ?? e.hp);
      return e.hp;
    }
    const maxHp = e.maxHp ?? 0;
    this.entities.delete(entityId);
    this.prevVelocities.delete(entityId);
    this.noDamageThisTick.delete(entityId);
    this.squishStates.delete(entityId);
    this.deformCooldowns.delete(entityId);
    this.hooks.writeHp(entityId, 0, maxHp);
    this.hooks.destroy(entityId);
    return 0;
  }

  private propIsSquishy(e: TrackedEntity): boolean {
    return e.squishy || this.hooks.squishAll?.() === true;
  }

  private applyDeformImpact(m: ImpactContactManifold, nx: number, ny: number, nz: number): void {
    const idA = m.entityA.index + 1;
    const idB = m.entityB.index + 1;
    const a = this.entities.get(idA);
    const b = this.entities.get(idB);
    const deformA = a?.deformable === true;
    const deformB = b?.deformable === true;
    if (!deformA && !deformB) return;
    const pt = m.points[0];
    if (!pt) return;
    const vA = this.prevVelocities.get(idA);
    const vB = this.prevVelocities.get(idB);
    const approach =
      ((vA?.[0] ?? 0) - (vB?.[0] ?? 0)) * nx +
      ((vA?.[1] ?? 0) - (vB?.[1] ?? 0)) * ny +
      ((vA?.[2] ?? 0) - (vB?.[2] ?? 0)) * nz;
    if (approach < this.config.deformMinImpact) return;
    if (deformA && !this.deformCooldowns.has(idA)) {
      this.deformCooldowns.set(idA, this.config.deformCooldown);
      this.hooks.emitDeformed({ entityId: idA, point: pt, dir: [-nx, -ny, -nz], speed: approach });
    }
    if (deformB && !this.deformCooldowns.has(idB)) {
      this.deformCooldowns.set(idB, this.config.deformCooldown);
      this.hooks.emitDeformed({ entityId: idB, point: pt, dir: [nx, ny, nz], speed: approach });
    }
  }

  private applySquishImpact(entityId: number, nx: number, ny: number, nz: number, normalSign: number): void {
    const e = this.entities.get(entityId);
    if (!e || !this.propIsSquishy(e)) return;
    const prevVel = this.prevVelocities.get(entityId);
    if (!prevVel) return;
    const vDotN = prevVel[0] * nx + prevVel[1] * ny + prevVel[2] * nz;
    const impactSpeed = normalSign * vDotN;
    if (impactSpeed < this.config.squishMinImpact) return;
    const rot = this.hooks.getRotation(entityId);
    if (!rot) return;
    const impulse = (impactSpeed - this.config.squishMinImpact) * this.config.squishImpulseGain;
    const qx = rot[0], qy = rot[1], qz = rot[2], qw = rot[3];
    const ux = -qx, uy = -qy, uz = -qz, us = qw;
    const uu = ux * ux + uy * uy + uz * uz;
    const dot = ux * nx + uy * ny + uz * nz;
    const cx = uy * nz - uz * ny;
    const cy = uz * nx - ux * nz;
    const cz = ux * ny - uy * nx;
    const lnx = 2 * dot * ux + (us * us - uu) * nx + 2 * us * cx;
    const lny = 2 * dot * uy + (us * us - uu) * ny + 2 * us * cy;
    const lnz = 2 * dot * uz + (us * us - uu) * nz + 2 * us * cz;
    const ax = Math.abs(lnx), ay = Math.abs(lny), az = Math.abs(lnz);
    const axis = ax >= ay && ax >= az ? 0 : ay >= az ? 1 : 2;
    const lnDom = axis === 0 ? lnx : axis === 1 ? lny : lnz;
    const dir = normalSign * (lnDom >= 0 ? 1 : -1);
    const existing = this.squishStates.get(entityId);
    if (existing && existing.axis === axis && existing.dir === dir) {
      existing.velocity += impulse;
    } else {
      this.squishStates.set(entityId, { amount: existing?.amount ?? 0, velocity: impulse, axis, dir });
    }
  }
}
