// ============================================================================
// PortalPropSystem — sim-side dynamic rigid-body portal traversal.
//
// Owns portal pair state per owner, prop-mouth edge detection, gradual
// kinematic passage through apertures, exit rigid transforms, anchored portal
// re-resolution, and renderer-facing straddling sets. Character-controller
// traversal remains app-specific because capsule motors differ; this system
// covers props and supplies the same math/latch primitives for player glue.
// ============================================================================

import {
  insidePortalAperture,
  PORTAL_HALF_H, PORTAL_HALF_W, PORTAL_MAX_RANGE,
  portalLocalPoint, portalNormal, portalQuatFromNormal,
  portalTransformDir, portalTransformPoint, portalTransformQuat,
  portalUp, quatConj, quatMul, quatRotateVec,
  type PortalDef,
} from "./portals";
import type { Quat, Vec3 } from "./types";

// portals.ts does not currently export a band constant; these values are the
// reference traversal tuning shared by placement and transit.
export const PORTAL_GRAB_BAND = 0.45;
export const PORTAL_BACK_BAND = 0.35;
export const PORTAL_TRANSIT_MAX_RADIUS = 1.0;
export const PORTAL_TRANSIT_MIN_SPEED = 1.8;
export const PORTAL_TRANSIT_MAX_TICKS = 300;
export interface PortalPropSystemOptions {
  /** Raycast filter for portal-gun shots. Omit to use the physics backend's
   *  unfiltered raycast; games with player/character collision bits should
   *  pass a filter that excludes them. */
  shotCollisionGroups?: number;
  /** Highest physics entity index treated as a dynamic prop candidate;
   *  indices above it are static world geometry. Default 0xFF00. */
  propEntityIndexMax?: number;
}


export interface PortalPropRecord<B = unknown> {
  body: B;
  slotIdx: number;
  shape: "box" | "sphere";
  halfExtents: Vec3;
  radius: number;
  hull?: unknown;
}

export interface PortalPropSample {
  entityId: number;
  pos: Vec3;
  vel: Vec3;
  rot: Quat;
}

export interface PortalPhysicsAdapter<B = unknown> {
  getTranslation(body: B, out: Vec3): void;
  getRotation(body: B, out: Quat): void;
  setTranslation(body: B, x: number, y: number, z: number, wake: boolean): void;
  setRotation(body: B, x: number, y: number, z: number, w: number, wake: boolean): void;
  getLinearVelocity(body: B): Vec3;
  setLinearVelocity(body: B, x: number, y: number, z: number, wake: boolean): void;
  getAngularVelocity(body: B): Vec3;
  setAngularVelocity(body: B, x: number, y: number, z: number, wake: boolean): void;
  setBodyType(body: B, type: "dynamic" | "kinematic"): void;
  wakeUp(body: B): void;
  raycast?(origin: Vec3, dir: Vec3, maxDistance: number, options?: { collisionGroups?: number }): {
    point: Vec3; normal: Vec3; entity: { index: number };
  } | null;
}

export interface PortalSystemHooks<B = unknown> {
  props(): Iterable<[number, PortalPropRecord<B>]>;
  prop(entityId: number): PortalPropRecord<B> | undefined;
  writePose(rec: PortalPropRecord<B>, pos: Vec3, rot: Quat, vel: Vec3): void;
  isHeld?(entityId: number): boolean;
  isGhostKinematic?(entityId: number): boolean;
  teleportImpactReset?(entityId: number, exitVel: Vec3): void;
  /** Mirror portal-pair state back into app-owned player state. */
  portalChanged?(pid: number, which: number, def: PortalDef | null): void;
  emit(kind: string, data: unknown): void;
}

interface PortalTrack { s: [number, number]; inside: [boolean, boolean] }
interface PortalOwner {
  pid: number;
  portals: [PortalDef | null, PortalDef | null];
}
interface PropTransit {
  portal: number;
  owner: number;
  driveVel: Vec3;
  angVel: Vec3;
  uRad: number;
  vRad: number;
  ticks: number;
  wasKinematic: boolean;
}

/** Band test shared by player/prop mouth probes. */
export function portalBandTest(u: number, v: number, s: number, expand: number): boolean {
  return insidePortalAperture(u, v, 1 + expand / PORTAL_HALF_W)
    && s < Math.max(PORTAL_GRAB_BAND, expand + 0.12) && s > -PORTAL_BACK_BAND - expand * 0.5;
}

export class PortalPropSystem<B = unknown> {
  private owners = new Map<number, PortalOwner>();
  private tracks = new Map<number, Map<number, PortalTrack>>();
  private transiting = new Map<number, PropTransit>();

  constructor(
    private physics: PortalPhysicsAdapter<B>,
    private hooks: PortalSystemHooks<B>,
    private options: PortalPropSystemOptions = {},
  ) {}

  ownerCount(): number { return this.owners.size; }
  transitingCount(): number { return this.transiting.size; }
  isTransiting(entityId: number): boolean { return this.transiting.has(entityId); }
  removeProp(entityId: number): void {
    if (this.transiting.delete(entityId)) this.emitStraddlers();
    this.tracks.forEach((trackMap) => trackMap.delete(entityId));
  }
  /** Complete every in-flight transit immediately (used before saving). */
  completeTransits(): number[] {
    const teleported: number[] = [];
    const entries = Array.from(this.transiting.entries());
    for (let i = 0; i < entries.length; i++) {
      const [entityId, tr] = entries[i];
      const rec = this.hooks.prop(entityId);
      const owner = this.owners.get(tr.owner);
      const src = owner?.portals[tr.portal];
      const dst = owner?.portals[1 - tr.portal];
      if (!rec || !owner || !src || !dst) continue;
      const pos: Vec3 = [0, 0, 0];
      const rot: Quat = [0, 0, 0, 1];
      this.physics.getTranslation(rec.body, pos);
      this.physics.getRotation(rec.body, rot);
      this.endTransitNow(entityId, rec);
      if (this.transitProp(owner, entityId, rec, src, dst, pos, tr.driveVel, rot)) teleported.push(entityId);
    }
    if (teleported.length) this.hooks.emit("prop_teleported", { entityIds: teleported });
    this.emitStraddlers();
    return teleported;
  }
  getPortal(pid: number, which: number): PortalDef | null { return this.owners.get(pid)?.portals[which] ?? null; }
  portalsFor(pid: number): [PortalDef | null, PortalDef | null] { return this.owners.get(pid)?.portals ?? [null, null]; }

  ensureOwner(pid: number): PortalOwner {
    let o = this.owners.get(pid);
    if (!o) {
      o = { pid, portals: [null, null] };
      this.owners.set(pid, o);
    }
    return o;
  }

  removeOwner(pid: number): void {
    this.setPortal(pid, 0, null);
    this.setPortal(pid, 1, null);
    this.owners.delete(pid);
    this.tracks.delete(pid);
  }

  /** Install/clear one portal end. Clearing breaks in-flight transits. */
  setPortal(pid: number, which: number, def: PortalDef | null): void {
    const owner = this.ensureOwner(pid);
    owner.portals[which] = def;
    if (!def) {
      const entries = Array.from(this.transiting.entries());
      for (let i = 0; i < entries.length; i++) {
        const [entityId, tr] = entries[i];
        if (tr.owner !== pid) continue;
        const rec = this.hooks.prop(entityId);
        this.transiting.delete(entityId);
        if (rec && !tr.wasKinematic) {
          this.physics.setBodyType(rec.body, "dynamic");
          this.physics.wakeUp(rec.body);
        }
      }
      this.emitStraddlers();
    }
    this.hooks.portalChanged?.(pid, which, def);
    this.hooks.emit("portal_updated", { pid, which, portal: def });
  }

  /** Raycast portal-gun placement. Dynamic box props can receive anchored
   *  portals; other hits produce static surface portals when the face fits. */
  placePortal(pid: number, which: number, origin: Vec3, direction: Vec3): boolean {
    if (!this.physics.raycast) return false;
    const dl = Math.hypot(direction[0], direction[1], direction[2]) || 1;
    const dir: Vec3 = [direction[0] / dl, direction[1] / dl, direction[2] / dl];
    const hit = this.physics.raycast(origin, dir, PORTAL_MAX_RANGE, this.options.shotCollisionGroups === undefined ? undefined : { collisionGroups: this.options.shotCollisionGroups });
    if (!hit) return false;
    const n = hit.normal;
    const upHint: Vec3 = Math.abs(n[1]) > 0.7 ? [dir[0], 0, dir[2]] : [0, 1, 0];
    if (hit.entity.index < (this.options.propEntityIndexMax ?? 0xFF00) && this.placePropPortal(pid, which, hit.entity.index + 1, hit.point, n, upHint)) return true;
    if (hit.entity.index < (this.options.propEntityIndexMax ?? 0xFF00)) return false;
    this.setPortal(pid, which, {
      pos: [hit.point[0] + n[0] * 0.02, hit.point[1] + n[1] * 0.02, hit.point[2] + n[2] * 0.02],
      quat: portalQuatFromNormal(n, upHint),
    });
    this.grabScan(pid, which);
    return true;
  }

  /** Try anchoring to a builtin box prop face. Returns false when the face or
   *  orientation cannot contain the whole ellipse. */
  placePropPortal(pid: number, which: number, entityId: number, point: Vec3, n: Vec3, upHint: Vec3): boolean {
    const rec = this.hooks.prop(entityId);
    if (!rec || rec.shape !== "box" || rec.hull) return false;
    const pos: Vec3 = [0, 0, 0];
    const rot: Quat = [0, 0, 0, 1];
    this.physics.getTranslation(rec.body, pos);
    this.physics.getRotation(rec.body, rot);
    const iq = quatConj(rot);
    const ln = quatRotateVec(iq, n);
    const ax = Math.abs(ln[0]) >= Math.abs(ln[1]) && Math.abs(ln[0]) >= Math.abs(ln[2]) ? 0
      : Math.abs(ln[1]) >= Math.abs(ln[2]) ? 1 : 2;
    if (Math.abs(ln[ax]) < 0.92) return false;
    const tangents = [0, 1, 2].filter((a) => a !== ax);
    const he = rec.halfExtents;
    const lp = quatRotateVec(iq, [point[0] - pos[0], point[1] - pos[1], point[2] - pos[2]]);
    const ROLL_90: Quat = [0, 0, Math.SQRT1_2, Math.SQRT1_2];
    const q0 = portalQuatFromNormal(n, upHint);
    const candidates = [q0, quatMul(q0, ROLL_90)];
    for (let ci = 0; ci < candidates.length; ci++) {
      const quat = candidates[ci];
      const lq = quatMul(iq, quat);
      const lr = quatRotateVec(lq, [1, 0, 0]);
      const lu = quatRotateVec(lq, [0, 1, 0]);
      const localPos: Vec3 = [0, 0, 0];
      let fits = true;
      for (let ti = 0; ti < tangents.length; ti++) {
        const a = tangents[ti];
        const ext = Math.abs(lr[a]) * PORTAL_HALF_W + Math.abs(lu[a]) * PORTAL_HALF_H;
        const room = he[a] - ext;
        if (room < -0.05) { fits = false; break; }
        const half = Math.max(0, room);
        localPos[a] = Math.max(-half, Math.min(half, lp[a]));
      }
      if (!fits) continue;
      localPos[ax] = Math.sign(ln[ax]) * (he[ax] + 0.02);
      const localQuat = lq;
      const off = quatRotateVec(rot, localPos);
      this.setPortal(pid, which, {
        pos: [pos[0] + off[0], pos[1] + off[1], pos[2] + off[2]],
        quat: quatMul(rot, localQuat),
        anchor: { entityId, localPos, localQuat },
      });
      this.grabScan(pid, which);
      return true;
    }
    return false;
  }

  /** Re-resolve prop-anchored portals. Call once per tick before scanning. */
  resolveAnchoredPortals(): void {
    const owners = Array.from(this.owners.values());
    for (let oi = 0; oi < owners.length; oi++) {
      const owner = owners[oi];
      for (let w = 0; w < 2; w++) {
        const def = owner.portals[w];
        const a = def?.anchor;
        if (!def || !a) continue;
        const rec = this.hooks.prop(a.entityId);
        if (!rec) { this.setPortal(owner.pid, w, null); continue; }
        const pos: Vec3 = [0, 0, 0];
        const rot: Quat = [0, 0, 0, 1];
        this.physics.getTranslation(rec.body, pos);
        this.physics.getRotation(rec.body, rot);
        const off = quatRotateVec(rot, a.localPos);
        def.pos[0] = pos[0] + off[0]; def.pos[1] = pos[1] + off[1]; def.pos[2] = pos[2] + off[2];
        const q = quatMul(rot, a.localQuat);
        def.quat[0] = q[0]; def.quat[1] = q[1]; def.quat[2] = q[2]; def.quat[3] = q[3];
      }
    }
  }

  /** One-shot grab of props already sitting inside a newly placed portal. */
  grabScan(pid: number, which: number): void {
    const owner = this.owners.get(pid);
    const src = owner?.portals[which];
    const dst = owner?.portals[1 - which];
    if (!owner || !src || !dst) return;
    const teleported: number[] = [];
    const props = Array.from(this.hooks.props());
    for (let i = 0; i < props.length; i++) {
      const [entityId, rec] = props[i];
      const pos: Vec3 = [0, 0, 0];
      const rot: Quat = [0, 0, 0, 1];
      this.physics.getTranslation(rec.body, pos);
      this.physics.getRotation(rec.body, rot);
      const [u, v, s] = portalLocalPoint(src, pos);
      if (!portalBandTest(u, v, s, rec.radius)) continue;
      if (this.hooks.isHeld?.(entityId) === true) continue;
      if (!this.propFitsPortalAperture(rec, src, pos, rot)) continue;
      if (rec.radius <= PORTAL_TRANSIT_MAX_RADIUS && insidePortalAperture(u, v)) {
        this.startTransit(pid, entityId, rec, which, [0, 0, 0], rot);
      } else if (this.transitProp(owner, entityId, rec, src, dst, pos, [0, 0, 0], rot)) {
        teleported.push(entityId);
      }
    }
    if (teleported.length) this.hooks.emit("prop_teleported", { entityIds: teleported });
  }

  /** Scan prop states against all open portal pairs. Samples normally come
   *  from the host's awake-body readback; sleeping/kinematic props can be
   *  appended with zero velocity. Returns teleported entity ids. */
  scanProps(samples: PortalPropSample[]): number[] {
    this.resolveAnchoredPortals();
    const openPairs = Array.from(this.owners.values()).filter((o) => o.portals[0] && o.portals[1]);
    const teleported: number[] = [];
    if (openPairs.length === 0) return teleported;
    for (let i = 0; i < samples.length; i++) {
      const sample = samples[i];
      const rec = this.hooks.prop(sample.entityId);
      if (!rec) continue;
      for (let pi = 0; pi < openPairs.length; pi++) {
        if (this.propStep(openPairs[pi], sample.entityId, rec, sample.pos, sample.vel, sample.rot)) {
          teleported.push(sample.entityId);
          break;
        }
      }
    }
    if (teleported.length) this.hooks.emit("prop_teleported", { entityIds: teleported });
    return teleported;
  }

  /** Drive transiting props. Call once per tick after scanProps(). */
  update(dt: number): void {
    if (this.transiting.size === 0) return;
    const teleported: number[] = [];
    let changed = false;
    const entries = Array.from(this.transiting.entries());
    for (let ei = 0; ei < entries.length; ei++) {
      const [entityId, tr] = entries[ei];
      const rec = this.hooks.prop(entityId);
      const owner = this.owners.get(tr.owner);
      const src = owner?.portals[tr.portal];
      const dst = owner?.portals[1 - tr.portal];
      if (!rec || !owner || !src || !dst) {
        this.transiting.delete(entityId);
        changed = true;
        if (rec && !tr.wasKinematic) {
          this.physics.setBodyType(rec.body, "dynamic");
          this.physics.wakeUp(rec.body);
        }
        continue;
      }
      const pos: Vec3 = [0, 0, 0];
      const rot: Quat = [0, 0, 0, 1];
      this.physics.getTranslation(rec.body, pos);
      this.physics.getRotation(rec.body, rot);
      const [u, v, s] = portalLocalPoint(src, pos);
      tr.ticks++;
      if (s <= -(rec.radius + 0.05) || tr.ticks > PORTAL_TRANSIT_MAX_TICKS) {
        this.endTransitNow(entityId, rec);
        changed = true;
        if (this.transitProp(owner, entityId, rec, src, dst, pos, tr.driveVel, rot)) teleported.push(entityId);
        continue;
      }
      if (s > Math.max(PORTAL_GRAB_BAND, rec.radius + 0.12) + 0.1 || !insidePortalAperture(u, v, 1.3)) {
        this.endTransitNow(entityId, rec);
        changed = true;
        continue;
      }
      let nx = pos[0] + tr.driveVel[0] * dt;
      let ny = pos[1] + tr.driveVel[1] * dt;
      let nz = pos[2] + tr.driveVel[2] * dt;
      const a = Math.max(0.02, PORTAL_HALF_W - tr.uRad);
      const b = Math.max(0.02, PORTAL_HALF_H - tr.vRad);
      const [nu, nv] = portalLocalPoint(src, [nx, ny, nz]);
      const e = (nu * nu) / (a * a) + (nv * nv) / (b * b);
      if (e > 1) {
        const k = 1 / Math.sqrt(e);
        const r = quatRotateVec(src.quat, [1, 0, 0]);
        const up = quatRotateVec(src.quat, [0, 1, 0]);
        const du = nu * k - nu, dv = nv * k - nv;
        nx += r[0] * du + up[0] * dv;
        ny += r[1] * du + up[1] * dv;
        nz += r[2] * du + up[2] * dv;
      }
      this.physics.setTranslation(rec.body, nx, ny, nz, false);
      this.hooks.writePose(rec, [nx, ny, nz], rot, tr.driveVel);
    }
    if (changed) this.emitStraddlers();
    if (teleported.length) this.hooks.emit("prop_teleported", { entityIds: teleported });
  }

  /** Renderer-facing straddle set. `playerTransits` can be supplied by app
   *  character-controller glue as [pid, entryPortal|null]. */
  emitStraddlers(playerTransits: [number, number | null][] = []): void {
    const transits: [number, number, number][] = [];
    this.transiting.forEach((tr, entityId) => transits.push([entityId, tr.owner, tr.portal]));
    this.hooks.emit("portal_straddling", { transits, players: playerTransits });
  }

  clearProps(): void {
    this.clearTransiting();
    this.tracks.forEach((trackMap) => trackMap.clear());
  }

  clearTransiting(): void {
    const entries = Array.from(this.transiting.entries());
    for (let i = 0; i < entries.length; i++) {
      const [entityId, tr] = entries[i];
      const rec = this.hooks.prop(entityId);
      if (rec && !tr.wasKinematic) {
        this.physics.setBodyType(rec.body, "dynamic");
        this.physics.wakeUp(rec.body);
      }
    }
    this.transiting.clear();
    this.emitStraddlers();
  }

  private propFitsPortalAperture(rec: PortalPropRecord<B>, src: PortalDef, pos: Vec3, rot: Quat): boolean {
    if (rec.shape === "sphere") return rec.radius <= Math.min(PORTAL_HALF_W, PORTAL_HALF_H) * 0.98;
    const [cu, cv] = portalLocalPoint(src, pos);
    const iq = quatConj(src.quat);
    const he = rec.halfExtents;
    for (let i = 0; i < 8; i++) {
      const w = quatRotateVec(rot, [
        (i & 1 ? 1 : -1) * he[0],
        (i & 2 ? 1 : -1) * he[1],
        (i & 4 ? 1 : -1) * he[2],
      ]);
      const l = quatRotateVec(iq, w);
      if (!insidePortalAperture(cu + l[0], cv + l[1])) return false;
    }
    return true;
  }

  private propStep(
    owner: PortalOwner,
    entityId: number,
    rec: PortalPropRecord<B>,
    pos: Vec3,
    vel: Vec3,
    rot: Quat,
  ): boolean {
    if (!owner.portals[0] || !owner.portals[1] || this.transiting.has(entityId)) return false;
    let trackMap = this.tracks.get(owner.pid);
    if (!trackMap) { trackMap = new Map(); this.tracks.set(owner.pid, trackMap); }
    let track = trackMap.get(entityId);
    if (!track) { track = { s: [NaN, NaN], inside: [false, false] }; trackMap.set(entityId, track); }
    for (let w = 0; w < 2; w++) {
      const src = owner.portals[w]!;
      const dst = owner.portals[1 - w]!;
      const [u, v, s] = portalLocalPoint(src, pos);
      const inside = insidePortalAperture(u, v)
        && s < Math.max(PORTAL_GRAB_BAND, rec.radius + 0.12)
        && s > -PORTAL_BACK_BAND - rec.radius * 0.5;
      const crossed = track.s[w] > 0 && s <= 0 && insidePortalAperture(u, v);
      const edge = inside && !track.inside[w];
      track.s[w] = s;
      if (edge || crossed) {
        const held = this.hooks.isHeld?.(entityId) === true;
        if (held || !this.propFitsPortalAperture(rec, src, pos, rot)) {
          track.inside[w] = held ? inside : false;
          continue;
        }
        track.inside[w] = inside;
        if (rec.radius <= PORTAL_TRANSIT_MAX_RADIUS && s > -(rec.radius + 0.05)) {
          this.startTransit(owner.pid, entityId, rec, w, vel, rot);
          return false;
        }
        return this.transitProp(owner, entityId, rec, src, dst, pos, vel, rot);
      }
      track.inside[w] = inside;
    }
    return false;
  }

  private startTransit(pid: number, entityId: number, rec: PortalPropRecord<B>, which: number, vel: Vec3, rot: Quat): void {
    if (this.transiting.has(entityId)) return;
    const src = this.owners.get(pid)?.portals[which];
    if (!src) return;
    const n = portalNormal(src);
    const inward = -(vel[0] * n[0] + vel[1] * n[1] + vel[2] * n[2]);
    const boost = Math.max(0, PORTAL_TRANSIT_MIN_SPEED - inward);
    const driveVel: Vec3 = [vel[0] - n[0] * boost, vel[1] - n[1] * boost, vel[2] - n[2] * boost];
    const av = this.physics.getAngularVelocity(rec.body);
    let uRad = rec.radius, vRad = rec.radius;
    if (rec.shape === "box") {
      const iq = quatConj(src.quat);
      const he = rec.halfExtents;
      uRad = vRad = 0;
      for (let i = 0; i < 8; i++) {
        const w = quatRotateVec(rot, [
          (i & 1 ? 1 : -1) * he[0],
          (i & 2 ? 1 : -1) * he[1],
          (i & 4 ? 1 : -1) * he[2],
        ]);
        const l = quatRotateVec(iq, w);
        uRad = Math.max(uRad, Math.abs(l[0]));
        vRad = Math.max(vRad, Math.abs(l[1]));
      }
    }
    const wasKinematic = this.hooks.isGhostKinematic?.(entityId) === true;
    if (!wasKinematic) this.physics.setBodyType(rec.body, "kinematic");
    this.physics.wakeUp(rec.body);
    this.transiting.set(entityId, { portal: which, owner: pid, driveVel, angVel: [...av], uRad, vRad, ticks: 0, wasKinematic });
    this.emitStraddlers();
  }

  private endTransitNow(entityId: number, rec: PortalPropRecord<B>): void {
    const tr = this.transiting.get(entityId);
    if (!tr) return;
    this.transiting.delete(entityId);
    const track = this.tracks.get(tr.owner)?.get(entityId);
    if (track) { track.s[tr.portal] = NaN; track.inside[tr.portal] = false; }
    if (!tr.wasKinematic && this.hooks.isGhostKinematic?.(entityId) !== true) {
      this.physics.setBodyType(rec.body, "dynamic");
      this.physics.setAngularVelocity(rec.body, tr.angVel[0], tr.angVel[1], tr.angVel[2], true);
    }
    this.physics.wakeUp(rec.body);
  }

  private transitProp(
    owner: PortalOwner,
    entityId: number,
    rec: PortalPropRecord<B>,
    src: PortalDef,
    dst: PortalDef,
    pos: Vec3,
    vel: Vec3,
    rot: Quat,
  ): boolean {
    const exitVel = portalTransformDir(src, dst, vel);
    const speed = Math.hypot(exitVel[0], exitVel[1], exitVel[2]);
    const newRot = portalTransformQuat(src, dst, rot);
    const n = portalNormal(dst);
    const tp = portalTransformPoint(src, dst, pos);
    const lift = speed >= 4 ? PORTAL_GRAB_BAND + 0.3 + rec.radius : rec.radius + 0.12;
    tp[0] += n[0] * lift; tp[1] += n[1] * lift; tp[2] += n[2] * lift;
    if (n[1] > 0.7 && speed < 4) {
      const ud = portalUp(dst);
      const nudge = PORTAL_HALF_W + rec.radius + 0.25;
      tp[0] += ud[0] * nudge; tp[1] += ud[1] * nudge; tp[2] += ud[2] * nudge;
    }
    this.physics.setTranslation(rec.body, tp[0], tp[1], tp[2], true);
    this.physics.setRotation(rec.body, newRot[0], newRot[1], newRot[2], newRot[3], true);
    this.physics.setLinearVelocity(rec.body, exitVel[0], exitVel[1], exitVel[2], true);
    const av = this.physics.getAngularVelocity(rec.body);
    const av2 = portalTransformDir(src, dst, av);
    this.physics.setAngularVelocity(rec.body, av2[0], av2[1], av2[2], true);
    this.hooks.teleportImpactReset?.(entityId, exitVel);
    this.hooks.writePose(rec, tp, newRot, exitVel);
    let trackMap = this.tracks.get(owner.pid);
    if (!trackMap) { trackMap = new Map(); this.tracks.set(owner.pid, trackMap); }
    let track = trackMap.get(entityId);
    if (!track) { track = { s: [NaN, NaN], inside: [false, false] }; trackMap.set(entityId, track); }
    const [eu, ev, es] = portalLocalPoint(dst, tp);
    track.s[0] = NaN; track.s[1] = NaN;
    track.inside[0] = false; track.inside[1] = false;
    track.inside[src === owner.portals[0] ? 1 : 0] = portalBandTest(eu, ev, es, rec.radius);
    return true;
  }
}
