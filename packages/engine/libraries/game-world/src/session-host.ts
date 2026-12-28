// ============================================================================
// session-host.ts — host-first multiplayer session orchestrator.
//
// Default wiring is host-authoritative, but authority is intentionally not
// hard-coded: worlds are app-owned handles and authorizeCommand can deny or
// rewrite guest input for hybrid/client-authoritative designs.
//
// Owns the WebSocket listener, the guest roster, world→guest assignment,
// snapshot/event relay, chat routing, and admin actions (kick/ban, world
// create/delete/settings). The actual world sims live in sim workers owned
// by game-module — SessionHost talks to them through SessionWorldHandle
// (sendCommand for {pid,cmd} envelopes + __net* meta-commands, onSimEvent
// for net_snapshot + forwarded events).
//
// Wire protocol: protocol.ts (JSON control frames + binary snapshot frames).
// ============================================================================

import { createWebSocketServer, type WsServer, type WsServerConnection } from "@downdraft/engine/libraries/networking";
import { createLogger } from "@downdraft/engine/util/logger";
import {
  decodeControl, encodeControl,
  DEFAULT_NET_PORT, DEFAULT_WORLD_SETTINGS, HOST_PID, PROTO_VERSION,
  type ClientMsg, type PlayerInfo, type ServerMsg, type WorldInfo, type WorldSettings,
} from "./session-protocol";
import { addBan, getBanList, removeBan } from "./session-identity";

const log = createLogger();

export const MAX_GUESTS = 7; // pid 1..7 (pid 0 is the host)

// ---------------------------------------------------------------------------
// World handle — game-module adapts each SimWebWorker to this shape.
// ---------------------------------------------------------------------------

export interface SessionWorldHandle {
  readonly worldId: number;
  settings: WorldSettings;
  /** sendCommand channel into the world worker (envelopes + __net* meta). */
  sendCommand(cmd: unknown): void;
  /** Subscribe to a sim event kind ("*" passes (data, kind)); returns unsubscribe. */
  onSimEvent(kind: string, cb: (data: unknown, kind: string) => void): () => void;
}

export interface SessionHostHooks {
  /** Currently-live worlds. worldId 0 (the primary world) must exist. */
  listWorlds(): SessionWorldHandle[];
  /** Spawn a world worker for a new worldId; the session assigns the id. */
  createWorld(worldId: number, settings: WorldSettings): Promise<SessionWorldHandle>;
  /** Tear down a world worker (guests are migrated first). */
  deleteWorld(worldId: number): Promise<void>;
  /** Host-local roster identity for pid 0. */
  hostInfo(): { name: string; modelId: string; customization: Record<string, unknown> };
  /** Local HUD chat sink (host sees the same chat feed guests do). */
  onChat?(pid: number, name: string, text: string): void;
  /** Roster changed — UI refresh. */
  onGuestsChanged?(): void;
  /** The host-local player (pid 0) touched a world portal — migrate them. */
  onLocalPortal?(worldId: number): void;
  /** Optional command authorization/rewrite hook. Return false to drop a
   *  command, true to forward unchanged, or a command object to forward a
   *  modified command. This is the standard escape point for hybrid or
   *  client-authoritative game rules; the session layer itself only routes. */
  authorizeCommand?(guest: { pid: number; clientId: string; name: string; worldId: number }, cmd: unknown, world: SessionWorldHandle): boolean | unknown;
  log?(msg: string): void;
}

interface Guest {
  pid: number;
  conn: WsServerConnection;
  clientId: string;
  name: string;
  worldId: number;
  modelId: string;
  customization: Record<string, unknown>;
}

// Sim-event kinds forwarded to guests as {t:"world_event"}. These are the
// renderer-visible effects the guest can't derive from snapshot deltas —
// paint decals, portal FX, explosions, splashes, vitals/death notices.
const FORWARDED_EVENTS = new Set([
  "prop_spawned", "prop_removed", "prop_destroyed", "prop_deformed",
  "paint_updated",
  "portal_updated", "portal_transit", "portal_straddling", "prop_teleported",
  "liquid_splash", "liquid_electrified", "liquid_kind_changed",
  "explosion",
  "player_damaged", "player_died", "player_respawned",
  "player_model_changed", "player_customization_changed",
  "fun_mode_changed", "pose_changed",
  "trail_delta", "trail_reset", "trail_anchor", "powder_state",
]);

export class SessionHost {
  private server: WsServer | null = null;
  private guests = new Map<number, Guest>();
  private bannedIds = new Set<string>();
  private worlds = new Map<number, SessionWorldHandle>();
  private worldUnsubs = new Map<number, Array<() => void>>();
  private nextWorldId = 1;
  private chatHistory: Array<{ pid: number; name: string; text: string }> = [];
  running = false;
  port = DEFAULT_NET_PORT;

  constructor(private hooks: SessionHostHooks) {}

  // ── Lifecycle ──

  async start(port = DEFAULT_NET_PORT): Promise<number> {
    if (this.running) return this.port;
    this.bannedIds = await getBanList();
    for (const w of this.hooks.listWorlds()) this.attachWorld(w);
    this.server = await createWebSocketServer({
      port,
      host: "0.0.0.0",
      onConnection: (conn) => this.onConnection(conn),
      onMessage: (conn, data) => this.onMessage(conn, data),
      onClose: (conn) => this.onClose(conn),
    });
    this.port = this.server.port;
    this.running = true;
    this.log(`session hosting on :${this.port}`);
    return this.port;
  }

  async stop(): Promise<void> {
    if (!this.running) return;
    this.running = false;
    [...this.guests.values()].forEach((g) => {
      this.sendTo(g, { t: "kicked", reason: "Session ended" });
      g.conn.close(1000, "session ended");
    });
    this.guests.clear();
    for (const w of this.worlds.values()) {
      w.sendCommand({ type: "__netDisable" });
    }
    for (const unsubs of this.worldUnsubs.values()) unsubs.forEach((u) => u());
    this.worldUnsubs.clear();
    this.worlds.clear();
    await this.server?.close();
    this.server = null;
    this.hooks.onGuestsChanged?.();
  }

  // ── World management ──

  private attachWorld(handle: SessionWorldHandle): void {
    this.worlds.set(handle.worldId, handle);
    handle.sendCommand({ type: "__netEnable", worldId: handle.worldId });
    const unsubs: Array<() => void> = [];
    unsubs.push(handle.onSimEvent("net_snapshot", (data) => {
      const frame = (data as { frame?: Uint8Array }).frame;
      if (!frame) return;
      for (const g of this.guests.values()) {
        if (g.worldId === handle.worldId) g.conn.send(frame);
      }
    }));
    // Keyframes are addressed to a single guest (join / world switch).
    unsubs.push(handle.onSimEvent("net_keyframe", (data) => {
      const d = data as { pid?: number; frame?: Uint8Array };
      const g = d.pid !== undefined ? this.guests.get(d.pid) : undefined;
      if (g && d.frame) g.conn.send(d.frame);
    }));
    // Join-time prop set (contentIds/paint) — addressed to the joining pid.
    unsubs.push(handle.onSimEvent("net_world_state", (data) => {
      const d = data as { pid?: number; props?: unknown[]; groundPaint?: string };
      const g = d.pid !== undefined ? this.guests.get(d.pid) : undefined;
      if (!g) return;
      this.sendTo(g, {
        t: "world_state", worldId: handle.worldId,
        props: d.props ?? [],
        paintPngs: d.groundPaint ? { ground: d.groundPaint } : {},
      });
    }));
    // World-portal touches — host-side consumption (not forwarded): guests
    // migrate via moveGuestToWorld, pid 0 via the local-portal hook.
    unsubs.push(handle.onSimEvent("world_portal_enter", (data) => {
      const d = data as { pid?: number; worldId?: number };
      if (d.pid === undefined || d.worldId === undefined) return;
      if (d.pid === HOST_PID) {
        this.broadcastAll({ t: "player_moved_world", pid: HOST_PID, worldId: d.worldId });
        this.hooks.onLocalPortal?.(d.worldId);
        return;
      }
      const g = this.guests.get(d.pid);
      if (g && d.worldId !== g.worldId && this.worlds.has(d.worldId)) {
        void this.moveGuestToWorld(g, d.worldId);
      }
    }));
    unsubs.push(handle.onSimEvent("*", (data, kind) => {
      if (!FORWARDED_EVENTS.has(kind)) return;
      const msg = encodeControl({ t: "world_event", worldId: handle.worldId, kind, data });
      for (const g of this.guests.values()) {
        if (g.worldId === handle.worldId) g.conn.send(msg);
      }
    }));
    this.worldUnsubs.set(handle.worldId, unsubs);
  }

  /** Create a world mid-session; broadcasts world_created to all guests. */
  async createWorld(settings?: Partial<WorldSettings>): Promise<WorldInfo> {
    const worldId = this.nextWorldId++;
    const merged: WorldSettings = { ...DEFAULT_WORLD_SETTINGS, ...settings, name: settings?.name ?? `World ${worldId}` };
    const handle = await this.hooks.createWorld(worldId, merged);
    handle.settings = merged;
    if (worldId >= this.nextWorldId) this.nextWorldId = worldId + 1;
    this.attachWorld(handle);
    const info: WorldInfo = { worldId, settings: merged };
    this.broadcastAll({ t: "world_created", world: info });
    return info;
  }

  /** Delete a world; its players migrate to world 0. */
  async deleteWorld(worldId: number): Promise<void> {
    if (worldId === 0 || !this.worlds.has(worldId)) return;
    for (const g of this.guests.values()) {
      if (g.worldId === worldId) await this.moveGuestToWorld(g, 0);
    }
    this.broadcastAll({ t: "world_deleted", worldId, migrateTo: 0 });
    const unsubs = this.worldUnsubs.get(worldId);
    unsubs?.forEach((u) => u());
    this.worldUnsubs.delete(worldId);
    this.worlds.delete(worldId);
    await this.hooks.deleteWorld(worldId);
  }

  /** Apply + broadcast a world settings update. */
  setWorldSettings(worldId: number, settings: Partial<WorldSettings>): void {
    const w = this.worlds.get(worldId);
    if (!w) return;
    w.settings = { ...w.settings, ...settings };
    w.sendCommand({ type: "__netWorldSettings", settings });
    this.broadcastAll({ t: "world_settings", worldId, settings: w.settings });
  }

  // ── Admin ──

  kick(pid: number, reason = "Kicked by host"): void {
    const g = this.guests.get(pid);
    if (!g) return;
    this.sendTo(g, { t: "kicked", reason });
    g.conn.close(1000, "kicked");
    this.dropGuest(g, reason);
  }

  async ban(pid: number): Promise<void> {
    const g = this.guests.get(pid);
    if (!g) return;
    await addBan(g.clientId);
    this.bannedIds.add(g.clientId);
    this.sendTo(g, { t: "banned" });
    g.conn.close(1000, "banned");
    this.dropGuest(g, "banned");
  }

  async unban(clientId: string): Promise<void> {
    await removeBan(clientId);
    this.bannedIds.delete(clientId);
  }

  bannedClientIds(): string[] { return [...this.bannedIds]; }

  // ── Roster ──

  roster(): PlayerInfo[] {
    const host = this.hooks.hostInfo();
    const list: PlayerInfo[] = [{
      pid: HOST_PID, name: host.name, worldId: 0,
      modelId: host.modelId, customization: host.customization, deaths: 0,
    }];
    for (const g of this.guests.values()) {
      list.push({ pid: g.pid, name: g.name, worldId: g.worldId, modelId: g.modelId, customization: g.customization, deaths: 0 });
    }
    return list;
  }

  worldInfos(): WorldInfo[] {
    return [...this.worlds.values()].map((w) => ({ worldId: w.worldId, settings: w.settings }));
  }

  /** Host-side world switch for the local player (same migration path). */
  playerWorld(pid: number): number {
    return this.guests.get(pid)?.worldId ?? 0;
  }

  // ── Chat ──

  /** Host-local chat entry point + guest relay target. */
  postChat(pid: number, name: string, text: string): void {
    const entry = { pid, name, text };
    this.chatHistory.push(entry);
    if (this.chatHistory.length > 200) this.chatHistory.shift();
    this.broadcastAll({ t: "chat", pid, name, text });
    this.hooks.onChat?.(pid, name, text);
  }

  // ── Connection handling ──

  private onConnection(_conn: WsServerConnection): void {
    // Guests are registered on `hello`; nothing to do at handshake time.
  }

  private onMessage(conn: WsServerConnection, data: Uint8Array | string): void {
    const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
    const msg = decodeControl(bytes) as ClientMsg | null;
    if (!msg) return;

    // Pre-hello: only `hello` is valid.
    const guest = [...this.guests.values()].find((g) => g.conn === conn);
    if (!guest) {
      if (msg.t === "hello") void this.onHello(conn, msg);
      return;
    }

    switch (msg.t) {
      case "cmd": {
        const w = this.worlds.get(guest.worldId);
        if (w) {
          const decision = this.hooks.authorizeCommand?.(guest, msg.cmd, w) ?? true;
          if (decision !== false) {
            w.sendCommand({ pid: guest.pid, cmd: decision === true ? msg.cmd : decision });
          }
        }
        break;
      }
      case "chat":
        if (typeof msg.text === "string" && msg.text.length > 0) {
          this.postChat(guest.pid, guest.name, msg.text.slice(0, 500));
        }
        break;
      case "world_switch":
        if (this.worlds.has(msg.worldId) && msg.worldId !== guest.worldId) {
          void this.moveGuestToWorld(guest, msg.worldId);
        }
        break;
      case "set_model": {
        guest.modelId = msg.modelId;
        if (msg.customization) guest.customization = msg.customization;
        const w = this.worlds.get(guest.worldId);
        w?.sendCommand({ pid: guest.pid, cmd: { type: "setPlayerModel", modelId: msg.modelId, customization: msg.customization } });
        this.broadcastAll({ t: "player_joined", player: this.guestInfo(guest) });
        break;
      }
      case "ping":
        this.sendTo(guest, { t: "pong", seq: msg.seq });
        break;
      default:
        break;
    }
  }

  private async onHello(conn: WsServerConnection, msg: Extract<ClientMsg, { t: "hello" }>): Promise<void> {
    const reject = (reason: string) => {
      conn.send(encodeControl({ t: "reject", reason }));
      conn.close(1000, reason);
    };
    if (msg.protoVer !== PROTO_VERSION) return reject(`protocol mismatch (host v${PROTO_VERSION})`);
    if (this.bannedIds.has(msg.clientId)) {
      conn.send(encodeControl({ t: "banned" }));
      conn.close(1000, "banned");
      return;
    }
    if (this.guests.size >= MAX_GUESTS) return reject("session full");

    const pid = this.allocPid();
    const guest: Guest = {
      pid, conn,
      clientId: msg.clientId,
      name: (msg.name || `Player ${pid}`).slice(0, 32),
      worldId: 0,
      modelId: msg.modelId ?? "default",
      customization: msg.customization ?? {},
    };
    this.guests.set(pid, guest);

    const world0 = this.worlds.get(0);
    world0?.sendCommand({
      type: "__netAddPlayer", pid,
      modelId: guest.modelId, customization: guest.customization,
    });

    this.sendTo(guest, {
      t: "welcome", pid, worldId: 0,
      worlds: this.worldInfos(),
      players: this.roster(),
    });
    this.broadcastAll({ t: "player_joined", player: this.guestInfo(guest) }, pid);
    this.log(`${guest.name} (pid ${pid}) joined`);
    this.hooks.onGuestsChanged?.();
  }

  private onClose(conn: WsServerConnection): void {
    const guest = [...this.guests.values()].find((g) => g.conn === conn);
    if (guest) this.dropGuest(guest);
  }

  private dropGuest(g: Guest, reason?: string): void {
    if (!this.guests.delete(g.pid)) return;
    this.worlds.get(g.worldId)?.sendCommand({ type: "__netRemovePlayer", pid: g.pid });
    this.broadcastAll({ t: "player_left", pid: g.pid, name: g.name, reason });
    this.log(`${g.name} left${reason ? ` (${reason})` : ""}`);
    this.hooks.onGuestsChanged?.();
  }

  /** Migrate a guest to another world: remove from old worker, add to new.
   *  world_assigned is sent BEFORE __netAddPlayer so the guest's NetSim is
   *  already bound to the new worldId when the join keyframe arrives. */
  private async moveGuestToWorld(g: Guest, worldId: number): Promise<void> {
    const from = this.worlds.get(g.worldId);
    const to = this.worlds.get(worldId);
    if (!to) return;
    from?.sendCommand({ type: "__netRemovePlayer", pid: g.pid });
    g.worldId = worldId;
    this.sendTo(g, { t: "world_assigned", worldId });
    to.sendCommand({ type: "__netAddPlayer", pid: g.pid, modelId: g.modelId, customization: g.customization });
    this.broadcastAll({ t: "player_moved_world", pid: g.pid, worldId }, g.pid);
    this.hooks.onGuestsChanged?.();
  }

  // ── Helpers ──

  private allocPid(): number {
    for (let pid = 1; pid <= MAX_GUESTS; pid++) {
      if (!this.guests.has(pid)) return pid;
    }
    return -1;
  }

  private guestInfo(g: Guest): PlayerInfo {
    return { pid: g.pid, name: g.name, worldId: g.worldId, modelId: g.modelId, customization: g.customization, deaths: 0 };
  }

  private sendTo(g: Guest, msg: ServerMsg): void {
    g.conn.send(encodeControl(msg));
  }

  private broadcastAll(msg: ServerMsg, exceptPid?: number): void {
    const frame = encodeControl(msg);
    for (const g of this.guests.values()) {
      if (g.pid !== exceptPid) g.conn.send(frame);
    }
  }

  private log(msg: string): void {
    log.info("session-host", msg);
    this.hooks.log?.(msg);
  }
}
