// ============================================================================
// net-sim.ts — guest-side stand-in for the local sim worker.
//
// The renderer/game-module talk to a "sim" object exposing a sim SAB, an
// input SAB, sendCommand, and sim events. On a guest there is no local
// physics world — NetSim owns a private sim SAB and plays host snapshots
// into the exact same layout (entities + PLR player slots), so the
// renderer, interpolation, and HUD code all work unchanged.
//
// Movement: commands (movePlayer etc.) are forwarded to the host over the
// session client; the returned SnapshotPlayer state lands in the PLR slot
// ~half-RTT later. Lightweight local prediction is layered on later behind
// a flag — v1 is render-only authority.
// ============================================================================

import {
  allocateInputBuffer, allocateSimBuffer,
  ENT, PLR, PLR_FLAG, SimBufferWriter,
} from "@downdraft/engine";
import { ENT_DATA, GAME_WORLD_PLR, GAME_WORLD_PLR_FLAG } from "./types";
import { decodeSnapshot, PLAYER_BITS, type WorldSnapshot } from "./session-codec";
import type { SessionClient } from "./session-client";

export type NetSimEventCb = (data: unknown, kind: string) => void;

export class NetSim {
  readonly simBuffer: SharedArrayBuffer;
  readonly inputBuffer: SharedArrayBuffer;
  private writer: SimBufferWriter;
  private client: SessionClient | null = null;
  private eventCbs = new Set<NetSimEventCb>();
  /** entityId → slotIdx is identity (slotIdx = entityId - 1) — same as host. */
  private liveEntities = new Set<number>();
  /** Last authoritative tick applied. */
  lastTick = 0;
  worldId = -1;
  private activeMask = 0;

  constructor() {
    this.simBuffer = allocateSimBuffer();
    this.inputBuffer = allocateInputBuffer();
    this.writer = new SimBufferWriter(this.simBuffer);
    this.writer.init();
  }

  attach(client: SessionClient): void {
    this.client = client;
  }

  // ── SimWorkerHost-shaped surface used by game-module ──

  getSimBuffer(): SharedArrayBuffer { return this.simBuffer; }
  getInputBuffer(): SharedArrayBuffer { return this.inputBuffer; }

  sendCommand(cmd: unknown): void {
    this.client?.sendCommand(cmd);
  }

  /** Mirror of SimWorkerHost.onSimEvent — NetSim re-emits forwarded events. */
  onSimEvent(_kind: string, cb: NetSimEventCb): () => void {
    this.eventCbs.add(cb);
    return () => this.eventCbs.delete(cb);
  }

  emitEvent(kind: string, data: unknown): void {
    this.eventCbs.forEach((cb) => cb(data, kind));
  }

  // ── Snapshot application ──

  applyFrame(frame: Uint8Array): void {
    const snap = decodeSnapshot(frame);
    if (snap) this.applySnapshot(snap, frame[0] === 2 /* MsgClass.SnapshotFull */);
  }

  applySnapshot(snap: WorldSnapshot, full: boolean): void {
    // worldId -1 = not yet bound (join race: the welcome→join continuation
    // hasn't run yet). Snapshots only ever arrive for the assigned world,
    // so adopt the frame's id.
    if (this.worldId === -1) this.worldId = snap.worldId;
    if (snap.worldId !== this.worldId) return;
    if (!full && snap.tick <= this.lastTick) return; // stale/out-of-order
    this.lastTick = snap.tick;

    if (full) {
      // Clear entities absent from the keyframe.
      const present = new Set(snap.upserts.map((e) => e.entityId));
      [...this.liveEntities].forEach((id) => { if (!present.has(id)) this.clearEntity(id); });
    }

    let maxSlot = -1;
    for (let i = 0; i < snap.upserts.length; i++) {
      const e = snap.upserts[i];
      const idx = e.entityId - 1;
      if (idx < 0) continue;
      const f32 = this.writer.getEntityF32(idx);
      const u32 = this.writer.getEntityU32(idx);
      // ENT.ID is the renderer-assigned model node id (prop-N), written by
      // the local prop_spawned handler after loadPropModel — never wire data.
      u32[ENT.TYPE] = e.type;
      f32[ENT.POS_X] = e.pos[0]; f32[ENT.POS_Y] = e.pos[1]; f32[ENT.POS_Z] = e.pos[2];
      f32[ENT.ROT_X] = e.rot[0]; f32[ENT.ROT_Y] = e.rot[1]; f32[ENT.ROT_Z] = e.rot[2]; f32[ENT.ROT_W] = e.rot[3];
      f32[ENT.SCALE] = e.scale;
      f32[ENT.VEL_X] = e.vel[0]; f32[ENT.VEL_Y] = e.vel[1]; f32[ENT.VEL_Z] = e.vel[2];
      f32[ENT.HEALTH] = e.health; f32[ENT.MAX_HEALTH] = e.maxHealth;
      u32[ENT.FLAGS] = e.flags;
      u32[ENT.CHUNK_X] = e.propFlags;
      f32[ENT_DATA.BURN + ENT.DATA] = e.burn;
      f32[ENT_DATA.SQUISH_AMOUNT + ENT.DATA] = e.squishAmount;
      f32[ENT_DATA.SQUISH_AXIS + ENT.DATA] = e.squishAxis;
      this.writer.markEntityDirty(idx);
      this.liveEntities.add(e.entityId);
      if (idx > maxSlot) maxSlot = idx;
    }
    for (let i = 0; i < snap.removes.length; i++) this.clearEntity(snap.removes[i]);
    if (maxSlot + 1 > this.count) {
      this.count = maxSlot + 1;
      this.writer.setEntityCount(this.count);
    }

    // Players → dedicated PLR slots (double-buffered for interpolation).
    let mask = 0;
    let maxPid = -1;
    for (let i = 0; i < snap.players.length; i++) {
      const sp = snap.players[i];
      const f32 = this.writer.getPlayerF32(sp.pid);
      const u32 = this.writer.getPlayerU32(sp.pid);
      f32[PLR.POS_X] = sp.pos[0]; f32[PLR.POS_Y] = sp.pos[1]; f32[PLR.POS_Z] = sp.pos[2];
      f32[PLR.HEADING] = sp.yaw;
      f32[PLR.HEALTH] = sp.health;
      f32[PLR.MAX_HEALTH] = sp.maxHealth;
      u32[PLR.PLAYER_ID] = sp.pid + 1;
      u32[PLR.FLAGS] =
        (sp.stateBits & PLAYER_BITS.POSE_MASK) |
        ((sp.stateBits & PLAYER_BITS.GROUNDED) ? PLR_FLAG.GROUNDED : 0) |
        ((sp.stateBits & PLAYER_BITS.SWIMMING) ? GAME_WORLD_PLR_FLAG.SWIMMING : 0) |
        ((sp.stateBits & PLAYER_BITS.DEAD) ? GAME_WORLD_PLR_FLAG.DEAD : 0);
      f32[GAME_WORLD_PLR.ACTIVE_TOOL] = (sp.stateBits & PLAYER_BITS.TOOL_MASK) >> PLAYER_BITS.TOOL_SHIFT;
      f32[GAME_WORLD_PLR.FUN_MODE] = (sp.stateBits & PLAYER_BITS.FUNMODE_MASK) >> PLAYER_BITS.FUNMODE_SHIFT;
      f32[GAME_WORLD_PLR.VEL_X] = sp.vel[0]; f32[GAME_WORLD_PLR.VEL_Y] = sp.vel[1]; f32[GAME_WORLD_PLR.VEL_Z] = sp.vel[2];
      f32[GAME_WORLD_PLR.MOVE_SEQ] = sp.inputSeq;
      this.writer.markPlayerDirty(sp.pid);
      mask |= 1 << sp.pid;
      if (sp.pid > maxPid) maxPid = sp.pid;
    }
    // Drop players absent from the snapshot (left / world-moved). The player
    // list is complete on every frame — not just keyframes — so diff the
    // previously-active mask each time.
    const goneMask = this.activeMask & ~mask;
    for (let pid = 0; pid < 8; pid++) {
      if (goneMask & (1 << pid)) {
        const u32 = this.writer.getPlayerU32(pid);
        u32[PLR.PLAYER_ID] = 0;
        this.writer.markPlayerDirty(pid);
      }
    }
    this.activeMask = mask;
    this.writer.setPlayerCount(maxPid + 1);
    this.writer.setActivePlayers(mask);
    this.writer.incrementTick();
  }

  /** Prepare for a world switch: wipe entities + players, reset tick. */
  resetWorld(worldId: number): void {
    this.worldId = worldId;
    this.lastTick = 0;
    this.activeMask = 0;
    [...this.liveEntities].forEach((id) => this.clearEntity(id));
    this.liveEntities.clear();
    for (let pid = 0; pid < 8; pid++) {
      const u32 = this.writer.getPlayerU32(pid);
      u32[PLR.PLAYER_ID] = 0;
      this.writer.markPlayerDirty(pid);
    }
    this.writer.setPlayerCount(0);
    this.writer.setActivePlayers(0);
    this.writer.incrementTick();
  }

  private clearEntity(entityId: number): void {
    const idx = entityId - 1;
    if (idx < 0) return;
    const u32 = this.writer.getEntityU32(idx);
    u32[ENT.TYPE] = 255;
    u32[ENT.ID] = 0;
    u32[ENT.PARENT_ID] = 0;
    this.writer.markEntityDirty(idx);
    this.liveEntities.delete(entityId);
  }

  /** Highest written slot + 1 — only grows; removals are slot clears. */
  private count = 0;
}
