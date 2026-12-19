// ============================================================================
// session-client.ts — guest side of the session protocol.
//
// Wraps a raw WebSocket (global WebSocket — Bun/Node ≥22/Deno/native shell
// all expose it) with the protocol.ts control codec. Delivers decoded
// snapshots + world events to NetSim and session/roster/chat notifications
// to the game-module session glue via callbacks.
// ============================================================================

import { createLogger } from "@downdraft/engine/util/logger";
import {
  decodeControl, encodeControl, MsgClass, PROTO_VERSION,
  type ClientMsg, type PlayerInfo, type ServerMsg, type WorldInfo,
} from "./session-protocol";
import { decodeSnapshot, type WorldSnapshot } from "./session-codec";

const log = createLogger();

export type ClientState =
  | "idle" | "connecting" | "joined" | "rejected" | "banned" | "kicked" | "closed";

export interface SessionClientEvents {
  /** Binary world-state frame (delta or full keyframe) for the assigned world. */
  onSnapshot?(snap: WorldSnapshot, full: boolean): void;
  /** Forwarded sim event for the world this guest is in. */
  onWorldEvent?(worldId: number, kind: string, data: unknown): void;
  /** Join/switch world prop set — contentIds + paint for props that
   *  pre-date the join (snapshot records don't carry contentIds). */
  onWorldState?(worldId: number, props: Array<Record<string, unknown>>, paintPngs: Record<string, string>): void;
  onChat?(pid: number, name: string, text: string): void;
  onPlayerJoined?(player: PlayerInfo): void;
  onPlayerLeft?(pid: number, name: string, reason?: string): void;
  onPlayerMovedWorld?(pid: number, worldId: number): void;
  onWorldCreated?(world: WorldInfo): void;
  onWorldDeleted?(worldId: number, migrateTo: number): void;
  /** The host moved this guest to another world (portal cross or admin). */
  onWorldAssigned?(worldId: number): void;
  onWorldSettings?(worldId: number, settings: WorldInfo["settings"]): void;
  onStateChange?(state: ClientState, detail?: string): void;
}

export class SessionClient {
  readonly events: SessionClientEvents;
  private ws: WebSocket | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private pingSeq = 0;
  private lastPingAt = 0;
  rttMs = 0;

  state: ClientState = "idle";
  /** Assigned by the host on welcome. */
  pid = -1;
  worldId = -1;
  worlds: WorldInfo[] = [];
  players: PlayerInfo[] = [];

  constructor(events: SessionClientEvents) {
    this.events = events;
  }

  get connected(): boolean { return this.state === "joined"; }

  /** Connect + hello + await welcome. Rejects via onStateChange("rejected"). */
  async connect(url: string, hello: { clientId: string; name: string; modelId?: string; customization?: Record<string, unknown> }): Promise<void> {
    if (this.state === "connecting" || this.state === "joined") return;
    this.setState("connecting");
    const WS = (globalThis as { WebSocket?: typeof WebSocket }).WebSocket;
    if (!WS) {
      this.setState("closed", "WebSocket unavailable in this runtime");
      throw new Error("WebSocket unavailable in this runtime");
    }
    const ws = new WS(url);
    ws.binaryType = "arraybuffer";
    this.ws = ws;

    await new Promise<void>((resolve, reject) => {
      const failTimer = setTimeout(() => {
        ws.close();
        reject(new Error("connect timed out"));
      }, 10000);
      ws.onopen = () => {
        clearTimeout(failTimer);
        this.sendRaw({ t: "hello", clientId: hello.clientId, name: hello.name, protoVer: PROTO_VERSION, modelId: hello.modelId, customization: hello.customization });
        resolve();
      };
      ws.onerror = () => {
        clearTimeout(failTimer);
        reject(new Error("connection failed"));
      };
    }).catch((e) => {
      this.setState("closed", String(e?.message ?? e));
      this.ws = null;
      throw e;
    });

    ws.onmessage = (e) => this.onFrame(e.data);
    ws.onclose = (e) => {
      this.stopPing();
      if (this.state !== "rejected" && this.state !== "banned" && this.state !== "kicked") {
        this.setState("closed", e.reason || `code ${e.code}`);
      }
    };
    ws.onerror = () => { /* onclose follows */ };

    // Await the welcome (or a reject/ban) — state transitions land in
    // onFrame → setState.
    await this.waitForJoin();
  }

  private joinWaiters: Array<() => void> = [];
  private waitForJoin(timeoutMs = 10000): Promise<void> {
    if (this.state !== "connecting") return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error("welcome timed out"));
      }, timeoutMs);
      this.joinWaiters.push(() => {
        clearTimeout(timer);
        if (this.state === "joined") resolve();
        else reject(new Error(this.state));
      });
    });
  }

  disconnect(): void {
    this.stopPing();
    this.ws?.close(1000, "leaving");
    this.ws = null;
    this.setState("closed");
  }

  // ── Sends ──

  sendCommand(cmd: unknown): void {
    this.sendRaw({ t: "cmd", cmd });
  }

  sendChat(text: string): void {
    this.sendRaw({ t: "chat", text });
  }

  requestWorldSwitch(worldId: number): void {
    this.sendRaw({ t: "world_switch", worldId });
  }

  sendSetModel(modelId: string, customization?: Record<string, unknown>): void {
    this.sendRaw({ t: "set_model", modelId, customization });
  }

  private sendRaw(msg: ClientMsg): void {
    if (this.ws?.readyState === 1 /* OPEN */) this.ws.send(encodeControl(msg));
  }

  // ── Receive ──

  private onFrame(data: unknown): void {
    const bytes = data instanceof ArrayBuffer
      ? new Uint8Array(data)
      : typeof data === "string"
        ? new TextEncoder().encode(data)
        : new Uint8Array(data as ArrayBufferLike);
    if (bytes.byteLength === 0) return;

    const cls = bytes[0];
    if (cls === MsgClass.Snapshot || cls === MsgClass.SnapshotFull) {
      const snap = decodeSnapshot(bytes);
      if (snap) this.events.onSnapshot?.(snap, cls === MsgClass.SnapshotFull);
      return;
    }

    const msg = decodeControl(bytes) as ServerMsg | null;
    if (!msg) return;
    switch (msg.t) {
      case "welcome":
        this.pid = msg.pid;
        this.worldId = msg.worldId;
        this.worlds = msg.worlds;
        this.players = msg.players;
        this.setState("joined");
        this.startPing();
        break;
      case "reject":
        this.setState("rejected", msg.reason);
        this.ws?.close();
        break;
      case "banned":
        this.setState("banned");
        this.ws?.close();
        break;
      case "kicked":
        this.setState("kicked", msg.reason);
        this.ws?.close();
        break;
      case "player_joined":
        this.players = [...this.players.filter((p) => p.pid !== msg.player.pid), msg.player];
        this.events.onPlayerJoined?.(msg.player);
        break;
      case "player_left":
        this.players = this.players.filter((p) => p.pid !== msg.pid);
        this.events.onPlayerLeft?.(msg.pid, msg.name, msg.reason);
        break;
      case "player_moved_world": {
        const p = this.players.find((q) => q.pid === msg.pid);
        if (p) p.worldId = msg.worldId;
        this.events.onPlayerMovedWorld?.(msg.pid, msg.worldId);
        break;
      }
      case "world_created":
        this.worlds = [...this.worlds.filter((w) => w.worldId !== msg.world.worldId), msg.world];
        this.events.onWorldCreated?.(msg.world);
        break;
      case "world_deleted":
        this.worlds = this.worlds.filter((w) => w.worldId !== msg.worldId);
        this.events.onWorldDeleted?.(msg.worldId, msg.migrateTo);
        break;
      case "world_assigned":
        this.worldId = msg.worldId;
        this.events.onWorldAssigned?.(msg.worldId);
        break;
      case "world_settings": {
        const w = this.worlds.find((q) => q.worldId === msg.worldId);
        if (w) w.settings = msg.settings;
        this.events.onWorldSettings?.(msg.worldId, msg.settings);
        break;
      }
      case "world_event":
        this.events.onWorldEvent?.(msg.worldId, msg.kind, msg.data);
        break;
      case "world_state":
        this.events.onWorldState?.(msg.worldId, msg.props as Array<Record<string, unknown>>, msg.paintPngs ?? {});
        break;
      case "chat":
        this.events.onChat?.(msg.pid, msg.name, msg.text);
        break;
      case "pong":
        this.rttMs = Math.max(0, performance.now() - this.lastPingAt);
        break;
    }
  }

  private startPing(): void {
    this.stopPing();
    this.pingTimer = setInterval(() => {
      this.lastPingAt = performance.now();
      this.sendRaw({ t: "ping", seq: ++this.pingSeq });
    }, 2000);
  }

  private stopPing(): void {
    if (this.pingTimer !== null) { clearInterval(this.pingTimer); this.pingTimer = null; }
  }

  private setState(state: ClientState, detail?: string): void {
    if (this.state === state) return;
    this.state = state;
    log.info("session-client", `${state}${detail ? `: ${detail}` : ""}`);
    this.events.onStateChange?.(state, detail);
    if (state !== "connecting") {
      const w = this.joinWaiters.splice(0);
      w.forEach((fn) => fn());
    }
  }
}
