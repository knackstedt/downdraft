// ============================================================================
// Standard prop physics materials / bounciness presets.
//
// These are data-only presets. Games apply them through their physics adapter
// (mass/restitution/friction/gravityScale on colliders/bodies). Restitution is
// the physics "bounciness" coefficient: 0 = dead stop, ~1 = nearly elastic.
// ============================================================================

import type { PropPhysicsMaterial } from "./types";

export enum WorldPhysicsPreset {
  Normal = 0,
  Moon = 1,
  ZeroG = 2,
  Bouncy = 3,
  Squishy = 4,
}

export const WORLD_PHYSICS_PRESET_PARAMS: Record<WorldPhysicsPreset, Omit<PropPhysicsMaterial, "mass">> = {
  [WorldPhysicsPreset.Normal]: { gravityScale: 1.0, restitution: 0.3, friction: 0.5 },
  [WorldPhysicsPreset.Moon]: { gravityScale: 0.16, restitution: 0.3, friction: 0.5 },
  [WorldPhysicsPreset.ZeroG]: { gravityScale: 0, restitution: 0.3, friction: 0.5 },
  [WorldPhysicsPreset.Bouncy]: { gravityScale: 1.0, restitution: 0.95, friction: 0.1 },
  // Bouncy enough to produce impact contacts, but less extreme so stacks settle.
  [WorldPhysicsPreset.Squishy]: { gravityScale: 1.0, restitution: 0.7, friction: 0.3 },
};

export function physicsPresetParams(mode: WorldPhysicsPreset): Omit<PropPhysicsMaterial, "mass"> {
  return WORLD_PHYSICS_PRESET_PARAMS[mode] ?? WORLD_PHYSICS_PRESET_PARAMS[WorldPhysicsPreset.Normal];
}

/** Merge a preset with per-prop material overrides. Undefined fields inherit
 *  the preset; mass always comes from the prop definition. */
export function materialWithPreset(
  base: PropPhysicsMaterial,
  mode: WorldPhysicsPreset,
  overrides: Partial<PropPhysicsMaterial> = {},
): PropPhysicsMaterial {
  const p = physicsPresetParams(mode);
  return {
    mass: overrides.mass ?? base.mass,
    restitution: overrides.restitution ?? p.restitution,
    friction: overrides.friction ?? p.friction,
    gravityScale: overrides.gravityScale ?? p.gravityScale,
  };
}
