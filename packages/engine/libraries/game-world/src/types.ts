// ============================================================================
// Shared types for the standard game-world toolkit.
//
// The toolkit reserves a conventional interpretation of several otherwise
// generic fields in the engine entity slot. Games that opt into these systems
// get a single layout shared by sim, renderer, persistence, and networking.
// ============================================================================

export type Vec2 = [number, number];
export type Vec3 = [number, number, number];
export type Vec4 = [number, number, number, number];
export type Quat = [number, number, number, number]; // xyzw

/** Entity types used by the reference game-world simulation. Games may use
 *  their own enum values; these are the toolkit defaults. */
export enum GameWorldEntityType {
  Prop = 0,
  Projectile = 1,
  Player = 2,
  Mannequin = 3,
}

/** Conventional DATA-area field mapping for game-world props. DATA begins at
 *  f32 index 22 in the engine entity slot; these values are offsets within it. */
export const GAME_WORLD_ENT_DATA = {
  /** Burn intensity 0..1 (0 = not burning). */
  BURN: 0,
  MASS: 1,
  RESTITUTION: 2,
  FRICTION: 3,
  GRAVITY_SCALE: 4,
  /** 0 = box, 1 = sphere (stored numerically in the f32 slot). */
  SHAPE: 5,
  /** Jelly compression amount along SQUISH_AXIS. */
  SQUISH_AMOUNT: 6,
  /** Signed axis code ±1=x, ±2=y, ±3=z; sign denotes the impacted side. */
  SQUISH_AXIS: 7,
} as const;

/** Conventional entity flag bitfield for toolkit props. The engine stores it
 *  in ENT.CHUNK_X by default in the reference implementation. */
export const GameWorldPropFlags = {
  Paintable: 1 << 0,
  PhysicsOverride: 1 << 1,
  Deformable: 1 << 2,
  Burning: 1 << 3,
} as const;

/** Optional contextual information accompanying lethal player damage. */
export interface DeathDetail {
  /** Impact speed in m/s — prop collisions and falls. */
  speed?: number;
  /** Prop mass in kg — prop collisions. */
  mass?: number;
  /** Killing prop's display/content name. */
  name?: string;
  /** Explosion power — explosions. */
  power?: number;
  /** Liquid kind id — liquid/shock/suffocation deaths. */
  kind?: string;
  /** True when the head was fully under the surface. */
  submerged?: boolean;
  /** Player display name, normally resolved renderer-side. */
  player?: string;
  /** Times the player has died of this cause this session (1-based). */
  count?: number;
}

export interface LiquidSplashData {
  bodyId: string;
  kind: string;
  enter: number;
  /** World position of the splash (y = surface height). */
  x: number; y: number; z: number;
  /** Impact speed (m/s) — drives droplet count + ripple strength. */
  speed: number;
  /** 1 when the splash is a steam puff (quenched fire). */
  steam?: number;
  /** 1 when the splasher is a player. */
  player?: number;
}

/** A detonation — renderers draw the fireball/flash/shockwave. */
export interface ExplosionData {
  x: number; y: number; z: number;
  radius: number;
  power: number;
}

/** A liquid body became electrically charged — everything inside is shocked
 *  while the charge decays. Renderers show surface sparks for the duration. */
export interface LiquidElectrifiedData {
  bodyId: string;
  kind: string;
  /** Charge level 0..1.5 — decay time ≈ charge / decay rate. */
  charge: number;
}

/** A body switched liquid kind (setLiquidKind command). */
export interface LiquidKindChangedData {
  bodyId: string;
  kind: string;
}

/** Emitted when a deformable prop takes a hard impact. Renderers dent the
 *  prop's mesh at the contact point (visual-only; physics colliders unchanged). */
export interface PropDeformedData {
  entityId: number;
  /** World-space contact point on the prop's surface. */
  point: Vec3;
  /** World-space direction the surface is pushed inward (unit vector). */
  dir: Vec3;
  /** Pre-impact approach speed along the contact normal (m/s). */
  speed: number;
}

/** Emitted when a prop's HP reaches zero — the prop is removed and renderers
 *  typically spawn a debris burst at the given position. */
export interface PropDestroyedData {
  entityId: number;
  contentId: string;
  position: Vec3;
  scale: number;
}

/** Physics material parameters for a dynamic prop. */
export interface PropPhysicsMaterial {
  mass: number;
  restitution: number;
  friction: number;
  gravityScale: number;
}

/** Optional gameplay material attributes. */
export interface PropGameplayMaterial extends PropPhysicsMaterial {
  /** Finite maximum HP; omitted/undefined means indestructible. */
  strength?: number;
  /** 0..1 — <0.3 fire-resistant, ~0.5 steady burn, >0.7 flash paper. */
  flammability?: number;
  /** Detonation power when destroyed/burned out (0/undefined = inert). */
  explosive?: number;
}

// Compatibility aliases used by the renderer/system implementations.
export const ENT_DATA = GAME_WORLD_ENT_DATA;
export const PropFlags = GameWorldPropFlags;

/** Conventional player-slot extension fields (indices 31–63). */
export const GAME_WORLD_PLR = {
  ACTIVE_TOOL: 31,
  FUN_MODE: 32,
  VEL_X: 33,
  VEL_Y: 34,
  VEL_Z: 35,
  MOVE_SEQ: 36,
} as const;

/** Additional player-slot flag bits used by the reference game-world layer. */
export const GAME_WORLD_PLR_FLAG = {
  DEAD: 1 << 2,
  SWIMMING: 1 << 3,
} as const;

// Compatibility aliases for the moved multiplayer/snapshot implementation.
export const GAME_PLR = GAME_WORLD_PLR;
export const GAME_PLR_FLAG = GAME_WORLD_PLR_FLAG;
