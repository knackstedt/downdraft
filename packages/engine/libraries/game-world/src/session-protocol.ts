// ============================================================================
// protocol.ts — Andrew's Sandbox session protocol
//
// Wire layout: one WebSocket binary frame per message.
//   byte 0 = MsgClass (JSON / SNAPSHOT / PING)
//   JSON class: UTF-8 JSON control payload follows.
//   SNAPSHOT class: packed binary world-state delta (see codec.ts).
//
// Roles: the host runs the authoritative sim workers (one per world) plus the
// WS server; guests send inputs/commands and apply snapshots. All message
// shapes below are versioned by PROTO_VERSION — mismatched peers are rejected
// at hello.
// ============================================================================

export const PROTO_VERSION = 1;
/** Default WS listen port for hosted sessions. */
export const DEFAULT_NET_PORT = 47666;
/** LAN discovery application tag (LanDiscovery filters on this). */
export const LAN_APP_TAG = "andrews-sandbox";

/** Wire message class — first byte of every frame. */
export const MsgClass = {
  /** UTF-8 JSON control message. */
  Json: 0,
  /** Binary world-state snapshot delta (codec.ts). */
  Snapshot: 1,
  /** Binary world-state keyframe (full entity set). */
  SnapshotFull: 2,
} as const;
export type MsgClass = (typeof MsgClass)[keyof typeof MsgClass];

// ---------------------------------------------------------------------------
// Shared structs
// ---------------------------------------------------------------------------

export type PlayerId = number;

/** Host-local player always occupies pid 0. */
export const HOST_PID = 0;

/** Per-world tunables the host can change mid-session. */
export interface WorldSettings {
  name: string;
  /** Sim speed multiplier (worker setSpeed). */
  simSpeed: number;
  /** World gravity Y (m/s^2). */
  gravity: number;
  /** Default FunMode for the world (moon gravity, bouncy props, ...). */
  funMode: number;
  /** Fire damage multiplier (0 = fire deals no damage). */
  fireDamageScale: number;
  /** Hazards (lava/acid/fire damage to players) enabled. */
  hazardsEnabled: boolean;
  /** Players can be damaged (by props/falls/explosions). */
  playerDamageEnabled: boolean;
  /** Guests may use tools (spawn/remove/fire/pour). False = move+chat only. */
  guestTools: boolean;
  /** Snapshot broadcast rate in Hz. */
  snapshotHz: number;
}

export const DEFAULT_WORLD_SETTINGS: WorldSettings = {
  name: "World",
  simSpeed: 1,
  gravity: -9.8,
  funMode: 0,
  fireDamageScale: 1,
  hazardsEnabled: true,
  playerDamageEnabled: true,
  guestTools: true,
  snapshotHz: 20,
};

export interface WorldInfo {
  worldId: number;
  settings: WorldSettings;
}

export interface PlayerInfo {
  pid: PlayerId;
  name: string;
  worldId: number;
  modelId: string;
  customization: Record<string, unknown>;
  deaths: number;
}

// ---------------------------------------------------------------------------
// Client → Server (guest → host)
// ---------------------------------------------------------------------------

export type ClientMsg =
  | { t: "hello"; clientId: string; name: string; protoVer: number; modelId?: string; customization?: Record<string, unknown> }
  | { t: "cmd"; cmd: unknown }
  | { t: "chat"; text: string }
  | { t: "world_switch"; worldId: number }
  | { t: "set_model"; modelId: string; customization?: Record<string, unknown> }
  | { t: "ping"; seq: number };

// ---------------------------------------------------------------------------
// Server → Client (host → guest)
// ---------------------------------------------------------------------------

export type ServerMsg =
  | { t: "welcome"; pid: PlayerId; worldId: number; worlds: WorldInfo[]; players: PlayerInfo[] }
  | { t: "reject"; reason: string }
  | { t: "player_joined"; player: PlayerInfo }
  | { t: "player_left"; pid: PlayerId; name: string; reason?: string }
  | { t: "player_moved_world"; pid: PlayerId; worldId: number }
  | { t: "world_created"; world: WorldInfo }
  | { t: "world_deleted"; worldId: number; migrateTo: number }
  | { t: "world_assigned"; worldId: number }
  | { t: "world_settings"; worldId: number; settings: WorldSettings }
  /** Forwarded sim event for a world (see EVENT_FORWARD rules in session-host). */
  | { t: "world_event"; worldId: number; kind: string; data: unknown }
  /** Full prop/world spawn set for the assigned world — precedes snapshots. */
  | { t: "world_state"; worldId: number; props: unknown[]; paintPngs: Record<string, string> }
  | { t: "chat"; pid: PlayerId; name: string; text: string }
  | { t: "kicked"; reason: string }
  | { t: "banned" }
  | { t: "pong"; seq: number };

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

/** Encode a JSON control message into a wire frame. */
export function encodeControl(msg: ClientMsg | ServerMsg): Uint8Array {
  const json = textEncoder.encode(JSON.stringify(msg));
  const out = new Uint8Array(1 + json.byteLength);
  out[0] = MsgClass.Json;
  out.set(json, 1);
  return out;
}

/** Decode a received frame. Returns the JSON message or null for non-JSON
 *  classes (snapshots are handled by codec.ts). */
export function decodeControl(frame: Uint8Array): ClientMsg | ServerMsg | null {
  if (frame.byteLength === 0 || frame[0] !== MsgClass.Json) return null;
  try {
    return JSON.parse(textDecoder.decode(frame.subarray(1)));
  } catch {
    return null;
  }
}
