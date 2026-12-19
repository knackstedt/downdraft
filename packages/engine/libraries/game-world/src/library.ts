// ============================================================================
// GameWorldLib — declarative library marker/config provider.
//
// Most game-world systems are adapter-driven and therefore intentionally remain
// explicit constructor wiring (physics ownership differs too much between games
// to infer safely). This descriptor gives apps a standard versioned feature
// declaration and carries shared configuration in the DI graph; the classes
// exported from this package are the primary integration surface.
// ============================================================================

import { resourceToken, type EngineLibrary } from "@downdraft/engine";
import { DEFAULT_IMPACT_CONFIG, type ImpactSystemConfig } from "./impact-system";
import type { LiquidBodyDef } from "./liquids";

export interface GameWorldLibConfig {
  liquidBodies?: LiquidBodyDef[];
  impact?: Partial<ImpactSystemConfig>;
  /** Whether multiplayer helpers use host-authoritative world workers by
   *  default. Games may still implement hybrid/client-authoritative worlds;
   *  the session layer itself only routes commands and snapshots. */
  hostAuthoritative?: boolean;
}

export interface GameWorldSharedConfig {
  liquidBodies: LiquidBodyDef[];
  impact: ImpactSystemConfig;
  hostAuthoritative: boolean;
}

export const GameWorldConfigTok = resourceToken<GameWorldSharedConfig>("game-world:config");

export const GameWorldLib: EngineLibrary<GameWorldLibConfig, GameWorldSharedConfig, null> = {
  name: "game-world",
  version: "1.0.0",
  provides: [GameWorldConfigTok],
  sim: {
    create(config, ctx) {
      const resolved: GameWorldSharedConfig = {
        liquidBodies: config.liquidBodies ?? [],
        impact: { ...DEFAULT_IMPACT_CONFIG, ...config.impact },
        hostAuthoritative: config.hostAuthoritative ?? true,
      };
      ctx.provide(GameWorldConfigTok, resolved);
      return resolved;
    },
    dispose() {},
  },
  tickPhase: "post-physics",
  defaultConfig: { hostAuthoritative: true },
};
