import type { PhysicsBackend, SnapshotHooks } from "./interface";
import { RealmTier } from "./interface";
import { isSerializedRealmManager, type RealmManager } from "./realm-manager";
import { decodeCoordinatedSnapshot, encodeCoordinatedSnapshot } from "./snapshot-codec";

/**
 * Snapshot manager for multiplayer / save-state support.
 *
 * - All realm tiers are snapshotted coherently every `snapshotInterval` ticks.
 * - Snapshot payloads include realm state plus RealmManager membership/bookkeeping.
 * - `onLateJoin(playerId)`: full coordinated snapshot + hook.
 * - `onReconnect(playerId, lastSeenTick)`: full coordinated snapshot (delta encoding is hook-owned).
 * - `predictionMode` configures snapshot frequency + reconciliation needs.
 *
 * API surface only — no networking transport (apps provide their own).
 */
export class SnapshotManager {
  private realmManager: RealmManager;
  private backend: PhysicsBackend;
  private snapshotInterval: number;
  private predictionMode: "server-authoritative" | "client-prediction";
  private hooks: SnapshotHooks | null = null;
  private tickCount: number = 0;
  /** Last snapshot per realm tier. */
  private lastSnapshots: Map<RealmTier, { data: Uint8Array; tick: number }> = new Map();
  /** Per-player last-seen tick (for reconnect delta). */
  private playerLastSeen: Map<string, number> = new Map();

  constructor(opts: {
    realmManager: RealmManager;
    backend: PhysicsBackend;
    snapshotInterval?: number;
    predictionMode?: "server-authoritative" | "client-prediction";
  }) {
    this.realmManager = opts.realmManager;
    this.backend = opts.backend;
    this.snapshotInterval = opts.snapshotInterval ?? 30;
    this.predictionMode = opts.predictionMode ?? "server-authoritative";
  }

  setSnapshotHooks(hooks: SnapshotHooks): void {
    this.hooks = hooks;
  }

  /**
   * Called every tick. Snapshots realms at their respective frequencies.
   */
  tick(): void {
    this.tickCount++;

    if (this.tickCount % this.snapshotInterval === 0) {
      this.snapshotAll();
    }
  }

  /**
   * Snapshot a specific realm tier.
   */
  snapshotRealm(tier: RealmTier): Uint8Array {
    const realm = this.realmManager.getRealm(tier);
    const data = realm.serialize();
    this.lastSnapshots.set(tier, { data, tick: this.tickCount });
    this.hooks?.onSnapshot?.(tier, data, this.tickCount);
    return data;
  }

  /**
   * Restore a realm from snapshot data.
   */
  restoreRealm(tier: RealmTier, data: Uint8Array): void {
    const realm = this.realmManager.getRealm(tier);
    realm.deserialize(data);
    this.hooks?.onRestore?.(tier, this.tickCount);
  }

  /**
   * Snapshot all realms and RealmManager metadata as one coordinated binary snapshot.
   */
  snapshotAll(): Uint8Array {
    const realms = [RealmTier.Near, RealmTier.Mid, RealmTier.Far].map((tier) => ({
      tier,
      data: this.snapshotRealm(tier),
    }));
    const encoded = encodeCoordinatedSnapshot({
      tick: this.tickCount,
      manager: this.realmManager.serializeState(),
      realms,
    });
    this.hooks?.onCoordinatedSnapshot?.(encoded, this.tickCount);
    return encoded;
  }

  /**
   * Restore all realms and RealmManager metadata from a coordinated snapshot.
   */
  restore(data: Uint8Array): void {
    const snapshot = decodeCoordinatedSnapshot(data);
    const tiers = new Set(snapshot.realms.map((realm) => realm.tier));
    const hasAllRealms = tiers.size === 3
      && tiers.has(RealmTier.Near)
      && tiers.has(RealmTier.Mid)
      && tiers.has(RealmTier.Far);
    if (!hasAllRealms) {
      throw new Error("Invalid physics snapshot: expected near, mid, and far realm payloads");
    }
    if (!isSerializedRealmManager(snapshot.manager)) {
      throw new Error("Invalid physics snapshot: malformed realm manager state");
    }

    snapshot.realms.forEach((realm) => {
      this.restoreRealm(realm.tier, realm.data);
      this.lastSnapshots.set(realm.tier, { data: realm.data, tick: snapshot.tick });
    });
    this.realmManager.restoreState(snapshot.manager);
    this.tickCount = snapshot.tick;
  }

  /**
   * Late join: full snapshot of all realms for a new player.
   * Invokes the `onLateJoin` hook if set.
   */
  onLateJoin(playerId: string): Uint8Array {
    const snapshot = this.snapshotAll();
    this.playerLastSeen.set(playerId, this.tickCount);
    this.hooks?.onLateJoin?.(playerId, snapshot, this.tickCount);
    return snapshot;
  }

  /**
   * Reconnect: delta snapshot from the player's last seen tick.
   * In server-authoritative mode, this is a full snapshot (no delta).
   * In client-prediction mode, the hook can compute a delta.
   */
  onReconnect(playerId: string, lastSeenTick: number): Uint8Array {
    const snapshot = this.snapshotAll();
    this.playerLastSeen.set(playerId, this.tickCount);
    this.hooks?.onReconnect?.(playerId, lastSeenTick, snapshot, this.tickCount);
    return snapshot;
  }

  /**
   * Get the last snapshot for a realm tier (or null if none).
   */
  getLastSnapshot(tier: RealmTier): { data: Uint8Array; tick: number } | null {
    return this.lastSnapshots.get(tier) ?? null;
  }

  getTickCount(): number {
    return this.tickCount;
  }

  getPredictionMode(): "server-authoritative" | "client-prediction" {
    return this.predictionMode;
  }

  reset(): void {
    this.tickCount = 0;
    this.lastSnapshots.clear();
    this.playerLastSeen.clear();
  }
}
