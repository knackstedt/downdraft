// ============================================================================
// codec.ts — binary world-snapshot codec for the session protocol
//
// Snapshot frame (after the u8 MsgClass header — MsgClass.Snapshot/.SnapshotFull):
//   u32 worldId
//   u32 tick
//   u16 upsertCount          — entities whose state changed since last emit
//     per entity (ENTITY_REC = 80 bytes):
//       u32 entityId, u8 type, u8 pad0, u16 pad1,
//       f32 pos[3], f32 rot[4] (xyzw), f32 scale, f32 vel[3],
//       f32 health, f32 maxHealth,
//       u32 flags (material modes), u32 propFlags (chunkX),
//       f32 burn, f32 squishAmount, i32 squishAxis
//   u16 removeCount, u32 entityId[]
//   u16 playerCount
//     per player (PLAYER_REC = 48 bytes):
//       u32 pid, f32 pos[3] (feet), f32 yaw, f32 vel[3],
//       u32 stateBits, f32 health, f32 maxHealth, u32 inputSeq
//
// stateBits packing: pose 0-1 | grounded 2 | swimming 3 | dead 4 |
//   activeTool 5-9 | funMode 10-12
// ============================================================================

export const ENTITY_REC = 80;
export const PLAYER_REC = 48;

export const PLAYER_BITS = {
  POSE_MASK: 0x3,
  GROUNDED: 1 << 2,
  SWIMMING: 1 << 3,
  DEAD: 1 << 4,
  TOOL_SHIFT: 5,
  TOOL_MASK: 0x1f << 5,
  FUNMODE_SHIFT: 10,
  FUNMODE_MASK: 0x7 << 10,
} as const;

export interface SnapshotEntity {
  entityId: number;
  type: number;
  pos: [number, number, number];
  rot: [number, number, number, number];
  scale: number;
  vel: [number, number, number];
  health: number;
  maxHealth: number;
  flags: number;
  propFlags: number;
  burn: number;
  squishAmount: number;
  squishAxis: number;
}

export interface SnapshotPlayer {
  pid: number;
  pos: [number, number, number];
  yaw: number;
  vel: [number, number, number];
  stateBits: number;
  health: number;
  maxHealth: number;
  /** Last movePlayer seq applied by the host (reconciliation). */
  inputSeq: number;
}

export interface WorldSnapshot {
  worldId: number;
  tick: number;
  upserts: SnapshotEntity[];
  removes: number[];
  players: SnapshotPlayer[];
}

// ---------------------------------------------------------------------------
// Writer
// ---------------------------------------------------------------------------

export class BinaryWriter {
  private buf: ArrayBuffer;
  private dv: DataView;
  offset = 0;

  constructor(initialCapacity = 8192) {
    this.buf = new ArrayBuffer(initialCapacity);
    this.dv = new DataView(this.buf);
  }

  private ensure(bytes: number): void {
    if (this.offset + bytes <= this.buf.byteLength) return;
    let cap = this.buf.byteLength * 2;
    while (cap < this.offset + bytes) cap *= 2;
    const next = new ArrayBuffer(cap);
    new Uint8Array(next).set(new Uint8Array(this.buf, 0, this.offset));
    this.buf = next;
    this.dv = new DataView(this.buf);
  }

  u8(v: number): this { this.ensure(1); this.dv.setUint8(this.offset, v); this.offset += 1; return this; }
  u16(v: number): this { this.ensure(2); this.dv.setUint16(this.offset, v); this.offset += 2; return this; }
  u32(v: number): this { this.ensure(4); this.dv.setUint32(this.offset, v); this.offset += 4; return this; }
  i32(v: number): this { this.ensure(4); this.dv.setInt32(this.offset, v); this.offset += 4; return this; }
  f32(v: number): this { this.ensure(4); this.dv.setFloat32(this.offset, v); this.offset += 4; return this; }

  /** Detach the written prefix as a fresh Uint8Array and reset. */
  take(): Uint8Array {
    const out = new Uint8Array(this.offset);
    out.set(new Uint8Array(this.buf, 0, this.offset));
    this.offset = 0;
    return out;
  }
}

// ---------------------------------------------------------------------------
// Reader
// ---------------------------------------------------------------------------

export class BinaryReader {
  private dv: DataView;
  offset = 0;

  constructor(private buf: Uint8Array) {
    this.dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  }

  u8(): number { const v = this.dv.getUint8(this.offset); this.offset += 1; return v; }
  u16(): number { const v = this.dv.getUint16(this.offset); this.offset += 2; return v; }
  u32(): number { const v = this.dv.getUint32(this.offset); this.offset += 4; return v; }
  i32(): number { const v = this.dv.getInt32(this.offset); this.offset += 4; return v; }
  f32(): number { const v = this.dv.getFloat32(this.offset); this.offset += 4; return v; }
  get remaining(): number { return this.buf.byteLength - this.offset; }
}

// ---------------------------------------------------------------------------
// Snapshot encode/decode
// ---------------------------------------------------------------------------

export function encodeSnapshot(
  cls: 1 | 2,
  worldId: number,
  tick: number,
  upserts: SnapshotEntity[],
  removes: number[],
  players: SnapshotPlayer[],
): Uint8Array {
  const w = new BinaryWriter(1024 + upserts.length * ENTITY_REC + players.length * PLAYER_REC);
  w.u8(cls);
  w.u32(worldId);
  w.u32(tick);
  w.u16(upserts.length);
  for (let i = 0; i < upserts.length; i++) {
    const e = upserts[i];
    w.u32(e.entityId).u8(e.type).u8(0).u16(0);
    w.f32(e.pos[0]).f32(e.pos[1]).f32(e.pos[2]);
    w.f32(e.rot[0]).f32(e.rot[1]).f32(e.rot[2]).f32(e.rot[3]);
    w.f32(e.scale);
    w.f32(e.vel[0]).f32(e.vel[1]).f32(e.vel[2]);
    w.f32(e.health).f32(e.maxHealth);
    w.u32(e.flags).u32(e.propFlags);
    w.f32(e.burn).f32(e.squishAmount).i32(e.squishAxis);
  }
  w.u16(removes.length);
  for (let i = 0; i < removes.length; i++) w.u32(removes[i]);
  w.u16(players.length);
  for (let i = 0; i < players.length; i++) {
    const p = players[i];
    w.u32(p.pid);
    w.f32(p.pos[0]).f32(p.pos[1]).f32(p.pos[2]);
    w.f32(p.yaw);
    w.f32(p.vel[0]).f32(p.vel[1]).f32(p.vel[2]);
    w.u32(p.stateBits);
    w.f32(p.health).f32(p.maxHealth);
    w.u32(p.inputSeq);
  }
  return w.take();
}

export function decodeSnapshot(frame: Uint8Array): WorldSnapshot | null {
  if (frame.byteLength < 9) return null;
  const r = new BinaryReader(frame);
  const cls = r.u8(); // caller already checked
  const worldId = r.u32();
  const tick = r.u32();
  void cls;

  const upserts: SnapshotEntity[] = [];
  const uCount = r.u16();
  for (let i = 0; i < uCount; i++) {
    const entityId = r.u32();
    const type = r.u8();
    r.u8(); r.u16(); // pad
    const pos: [number, number, number] = [r.f32(), r.f32(), r.f32()];
    const rot: [number, number, number, number] = [r.f32(), r.f32(), r.f32(), r.f32()];
    const scale = r.f32();
    const vel: [number, number, number] = [r.f32(), r.f32(), r.f32()];
    const health = r.f32();
    const maxHealth = r.f32();
    const flags = r.u32();
    const propFlags = r.u32();
    const burn = r.f32();
    const squishAmount = r.f32();
    const squishAxis = r.i32();
    upserts.push({ entityId, type, pos, rot, scale, vel, health, maxHealth, flags, propFlags, burn, squishAmount, squishAxis });
  }

  const removes: number[] = [];
  const rCount = r.u16();
  for (let i = 0; i < rCount; i++) removes.push(r.u32());

  const players: SnapshotPlayer[] = [];
  const pCount = r.u16();
  for (let i = 0; i < pCount; i++) {
    const pid = r.u32();
    const pos: [number, number, number] = [r.f32(), r.f32(), r.f32()];
    const yaw = r.f32();
    const vel: [number, number, number] = [r.f32(), r.f32(), r.f32()];
    const stateBits = r.u32();
    const health = r.f32();
    const maxHealth = r.f32();
    const inputSeq = r.u32();
    players.push({ pid, pos, yaw, vel, stateBits, health, maxHealth, inputSeq });
  }

  return { worldId, tick, upserts, removes, players };
}
