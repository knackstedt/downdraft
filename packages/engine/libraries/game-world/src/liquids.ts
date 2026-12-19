// ============================================================================
// Liquid system — shared definitions consumed by BOTH the sim worker
// (containment, buoyancy, damage, electrocution) and the renderer (basin/pool
// meshes, surface shading, swim assist). Everything here is pure data + pure
// functions so the two sides never drift apart.
// ============================================================================

// ── Liquid kinds ────────────────────────────────────────────────────────────
// A "kind" is a bundle of physical + visual attributes. Sims read density /
// viscosity / damagePerSecond / conductivity / extinguishes / ignites;
// renderers read the color/opacity/emissive/wave/splash fields. Adding a new
// liquid = one entry here — both pools can be retargeted to it at runtime via
// the setLiquidKind command.

export type LiquidKindId = "water" | "lava" | "acid" | "tar" | "honey" | "soup";

/** Procedural surface-detail family drawn by the liquid fragment shader. */
export type LiquidPattern = "water" | "crust" | "bubbles" | "swirl";
/** WGSL branch id for each pattern (u.misc.z in the liquid shader). */
export const LIQUID_PATTERN_ID: Record<LiquidPattern, number> = {
  water: 0, crust: 1, bubbles: 2, swirl: 3,
};

export interface LiquidKindDef {
  id: LiquidKindId;
  label: string;
  /** kg/m³ — drives buoyancy (Archimedes: denser liquids float more props). */
  density: number;
  /** Per-second velocity damping while submerged — "thickness". Water ~1.4,
   *  honey/tar very high. */
  viscosity: number;
  /** HP/sec dealt to the player and destructible props while submerged. */
  damagePerSecond: number;
  /** 0..1 — how well the liquid carries a charge. Explosions inside a
   *  conductive body electrify it; submerged entities take shock damage. */
  conductivity: number;
  /** Extinguishes burning props (water, honey, soup). */
  extinguishes: boolean;
  /** Ignites flammable props on contact (lava). */
  ignites: boolean;
  /** Player swim speed multiplier (viscosity also slows swimming). */
  swimSpeedMul: number;
  /** Scales the motor's float/dive accel while submerged — ~0 is a liquid the
   *  player effectively can't swim in (tar). */
  swimForceMul: number;
  /** Scales the passive sink rate — quicksand-like liquids pull down fast. */
  swimSinkMul: number;
  /** Scales the max vertical swim speed. */
  swimVertMul: number;
  /** Scales the vault-out launch at the liquid's edge — 0 = no climbing out
   *  (tar traps like quicksand). */
  swimVaultMul: number;
  // ── Visuals ──
  /** Surface color at the crest / thin areas. */
  color: [number, number, number];
  /** Color at depth / wave troughs. */
  deepColor: [number, number, number];
  /** Additive emissive tint (lava glow). */
  emissive: [number, number, number];
  /** Base alpha at the surface. */
  opacity: number;
  /** Fake-mode procedural wave amplitude (m). */
  waveAmp: number;
  /** Fake-mode wave travel speed multiplier. */
  waveSpeed: number;
  /** Scales splash droplet count/size when something enters. */
  splashiness: number;
  /** Wave-equation damping per step (sim mode) — higher = thicker, deadens
   *  ripples fast (honey/tar ≈ 0.86, water ≈ 0.985). */
  rippleDamping: number;
  // ── Surface shader styling ──
  /** Which procedural detail pattern the fragment shader draws. */
  pattern: LiquidPattern;
  /** Rim/crest foam amount (0..1) — lather ring + whitecaps. */
  foam: number;
  /** Detail-normal strength — how strongly the fine procedural surface
   *  detail perturbs lighting (tar ≈ 0.1 glassy, water ≈ 0.45 rippled). */
  bump: number;
  /** Specular/reflectivity 0..1 — scales sky reflection and the sun
   *  highlight (tar ≈ 0.05 matte, water = 1). */
  gloss: number;
}

export const LIQUID_KINDS: Record<LiquidKindId, LiquidKindDef> = {
  water: {
    id: "water", label: "Water",
    density: 1000, viscosity: 1.4,
    damagePerSecond: 0, conductivity: 1.0,
    extinguishes: true, ignites: false, swimSpeedMul: 0.65,
    swimForceMul: 1.0, swimSinkMul: 1.0, swimVertMul: 1.0, swimVaultMul: 1.0,
    color: [0.12, 0.35, 0.5], deepColor: [0.02, 0.1, 0.2],
    emissive: [0, 0, 0], opacity: 0.72,
    waveAmp: 0.02, waveSpeed: 1.0, splashiness: 1.0, rippleDamping: 0.985,
    pattern: "water", foam: 0.85, bump: 0.45, gloss: 1.0,
  },
  lava: {
    id: "lava", label: "Lava",
    density: 2600, viscosity: 4.5,
    // 450 hp/s — ~0.2s submerged is fatal at 100hp; a toe-dip still maims.
    damagePerSecond: 450, conductivity: 0.05,
    // Molten rock is dense (you'd float) but swimming uphill against the burn
    // is nearly hopeless — weak forces, partial vault, and it won't save you.
    extinguishes: false, ignites: true, swimSpeedMul: 0.15,
    swimForceMul: 0.35, swimSinkMul: 0.6, swimVertMul: 0.5, swimVaultMul: 0.5,
    color: [1.0, 0.42, 0.05], deepColor: [0.55, 0.08, 0.0],
    emissive: [1.0, 0.3, 0.02], opacity: 1.0,
    waveAmp: 0.012, waveSpeed: 0.3, splashiness: 0.4, rippleDamping: 0.9,
    pattern: "crust", foam: 0.0, bump: 0.3, gloss: 0.0,
  },
  acid: {
    id: "acid", label: "Acid",
    density: 1100, viscosity: 1.2,
    damagePerSecond: 25, conductivity: 0.9,
    extinguishes: true, ignites: false, swimSpeedMul: 0.55,
    swimForceMul: 1.0, swimSinkMul: 1.0, swimVertMul: 1.0, swimVaultMul: 1.0,
    color: [0.35, 0.85, 0.15], deepColor: [0.08, 0.35, 0.04],
    emissive: [0.05, 0.18, 0.02], opacity: 0.78,
    waveAmp: 0.018, waveSpeed: 1.3, splashiness: 0.9, rippleDamping: 0.98,
    pattern: "bubbles", foam: 0.6, bump: 0.35, gloss: 0.7,
  },
  tar: {
    id: "tar", label: "Tar",
    // Fast quicksand: enormous drag on props, near-zero swim force, a strong
    // passive sink, and no vault — once you're in, you're not getting out.
    density: 1150, viscosity: 24.0,
    damagePerSecond: 0, conductivity: 0.0,
    extinguishes: true, ignites: false, swimSpeedMul: 0.05,
    swimForceMul: 0.08, swimSinkMul: 3.0, swimVertMul: 0.35, swimVaultMul: 0.0,
    color: [0.06, 0.05, 0.045], deepColor: [0.015, 0.012, 0.01],
    emissive: [0, 0, 0], opacity: 1.0,
    waveAmp: 0.004, waveSpeed: 0.15, splashiness: 0.25, rippleDamping: 0.86,
    pattern: "swirl", foam: 0.0, bump: 0.12, gloss: 0.05,
  },
  honey: {
    id: "honey", label: "Honey",
    // Very sticky: heavy prop drag, sluggish paddling, a sticky pull-down,
    // and vaulting out is a slog — but not a trap like tar.
    density: 1400, viscosity: 14.0,
    damagePerSecond: 0, conductivity: 0.0,
    extinguishes: true, ignites: false, swimSpeedMul: 0.12,
    swimForceMul: 0.4, swimSinkMul: 1.3, swimVertMul: 0.5, swimVaultMul: 0.9,
    color: [0.85, 0.55, 0.08], deepColor: [0.45, 0.24, 0.02],
    emissive: [0.08, 0.04, 0.0], opacity: 0.9,
    waveAmp: 0.006, waveSpeed: 0.25, splashiness: 0.3, rippleDamping: 0.88,
    pattern: "swirl", foam: 0.15, bump: 0.2, gloss: 0.5,
  },
  soup: {
    id: "soup", label: "Soup",
    density: 1030, viscosity: 2.2,
    damagePerSecond: 0, conductivity: 0.4,
    extinguishes: true, ignites: false, swimSpeedMul: 0.5,
    swimForceMul: 0.9, swimSinkMul: 0.9, swimVertMul: 0.9, swimVaultMul: 1.0,
    color: [0.75, 0.42, 0.12], deepColor: [0.4, 0.2, 0.05],
    emissive: [0.03, 0.015, 0.0], opacity: 0.88,
    waveAmp: 0.012, waveSpeed: 0.7, splashiness: 0.7, rippleDamping: 0.96,
    pattern: "swirl", foam: 0.5, bump: 0.4, gloss: 0.5,
  },
};

export function liquidKind(id: string | undefined): LiquidKindDef {
  return LIQUID_KINDS[(id as LiquidKindId) ?? "water"] ?? LIQUID_KINDS.water;
}

// ── Liquid body definitions ─────────────────────────────────────────────────
// Two shapes: "basin" (in-ground rectangular pool with a depth profile carved
// into the ground plane) and "cylinder" (above-ground round pool with a wall).

export interface BasinBodyDef {
  shape: "basin";
  /** Hole rect in the ground plane (world XZ). The basin mesh insets its
   *  walls by `wallInset` inside this rect; the ground shader discards the
   *  full rect and the coping lip covers the seam. */
  x0: number; z0: number; x1: number; z1: number;
  /** Inset of the water wall inside the hole rect (m). */
  wallInset: number;
  /** Basin depth below y=0 at parametric u along the long axis (0..1). */
  depthAt: (u: number) => number;
  /** Water surface height (world y). */
  surfaceY: number;
}

export interface CylinderBodyDef {
  shape: "cylinder";
  cx: number; cz: number;
  /** Inner radius of the pool wall. */
  radius: number;
  /** Wall thickness. */
  wall: number;
  /** Wall top height (world y). */
  wallTop: number;
  /** Interior floor height (world y). */
  floorY: number;
  /** Water surface height (world y). */
  surfaceY: number;
}

export type LiquidBodyShape = BasinBodyDef | CylinderBodyDef;

export interface LiquidBodyDef {
  id: string;
  label: string;
  kind: LiquidKindId;
  /** "fake" = animated shader surface, cheapest. "sim" = renderer-side wave
   *  heightfield driven by real splash events; costs a small CPU grid. */
  mode: "fake" | "sim";
  shape: LiquidBodyShape;
}

/** The two pools in the map. Geometry is shared with the collider builders so
 *  the physics and visuals always agree. */
export const POOL_MAIN: LiquidBodyDef & { shape: BasinBodyDef } = {
  id: "pool_main",
  label: "Pool",
  kind: "water",
  mode: "sim",
  shape: {
    shape: "basin",
    // 20m × 12m pool east of spawn.
    x0: 6, z0: -24, x1: 26, z1: -12,
    wallInset: 0.35,
    // Depth profile along +x: a shallow wading shelf, a play slope, then a
    // deep end with a small diving-well dip.
    depthAt: (u: number): number => {
      const shallow = 1.0, deep = 3.0;
      if (u < 0.18) return shallow;
      if (u < 0.62) {
        const t = (u - 0.18) / 0.44;
        return shallow + (deep - shallow) * t * t * (3 - 2 * t); // smoothstep
      }
      return deep + 0.5 * Math.exp(-((u - 0.9) * (u - 0.9)) / 0.004); // diving well
    },
    surfaceY: -0.25,
  },
};

export const POOL_ROUND: LiquidBodyDef & { shape: CylinderBodyDef } = {
  id: "pool_round",
  label: "Round Pool",
  kind: "water",
  mode: "sim",
  shape: {
    shape: "cylinder",
    cx: -16, cz: 14,
    radius: 4.0, wall: 0.18,
    wallTop: 1.25, floorY: 0.12,
    surfaceY: 1.05,
  },
};

export const SANDBOX_LIQUID_BODIES: LiquidBodyDef[] = [POOL_MAIN, POOL_ROUND];

// ── Hazard row — one small in-ground basin per other liquid kind, south of
// the main pool (z −36..−30). 8×6m each, 2m gaps, mixed depth profiles and
// render modes so the kind attributes are easy to compare side by side.

function hazardBasin(
  id: string, label: string, kind: LiquidKindId, mode: "fake" | "sim",
  x0: number, z0: number, x1: number, z1: number,
  surfaceY: number, depthAt: (u: number) => number,
): LiquidBodyDef & { shape: BasinBodyDef } {
  return {
    id, label, kind, mode,
    shape: { shape: "basin", x0, z0, x1, z1, wallInset: 0.35, depthAt, surfaceY },
  };
}

export const POOL_LAVA = hazardBasin(
  "pool_lava", "Lava Pit", "lava", "fake",
  -36, -36, -28, -30, -0.35,
  // Shallow bowl — lava pools sit low in a depression.
  (u) => 0.4 + 1.0 * Math.pow(4 * u * (1 - u), 1.5),
);
export const POOL_ACID = hazardBasin(
  "pool_acid", "Acid Bath", "acid", "sim",
  -26, -36, -18, -30, -0.2,
  // Flat floor with a dissolving pit at the east end.
  (u) => 1.0 + 0.6 * Math.exp(-((u - 0.85) * (u - 0.85)) / 0.01),
);
export const POOL_TAR = hazardBasin(
  "pool_tar", "Tar Pit", "tar", "fake",
  -16, -36, -8, -30, -0.1,
  // Barely a depression — tar sits in a shallow pan.
  () => 0.55,
);
export const POOL_HONEY = hazardBasin(
  "pool_honey", "Honey Pot", "honey", "fake",
  -6, -36, 2, -30, -0.2,
  // Gentle bowl.
  (u) => 0.7 + 0.4 * (1 - (2 * u - 1) * (2 * u - 1)),
);
export const POOL_SOUP = hazardBasin(
  "pool_soup", "Soup Bowl", "soup", "sim",
  4, -36, 12, -30, -0.2,
  // Deep pot with a small raised hump mid-west (the "meatball").
  (u) => 1.3 - 0.35 * Math.exp(-((u - 0.35) * (u - 0.35)) / 0.008),
);

SANDBOX_LIQUID_BODIES.push(POOL_LAVA, POOL_ACID, POOL_TAR, POOL_HONEY, POOL_SOUP);

/** All in-ground basin shapes — the ground shader and the ground collider
 *  both cut a hole for each of these. */
export function basinRects(): BasinBodyDef[] {
  const out: BasinBodyDef[] = [];
  for (let i = 0; i < SANDBOX_LIQUID_BODIES.length; i++) {
    const s = SANDBOX_LIQUID_BODIES[i].shape;
    if (s.shape === "basin") out.push(s);
  }
  return out;
}

// ── Queries (pure — used by sim for physics and renderer for swim assist) ──

/** True when (x, z) is inside the body's horizontal footprint. */
export function inFootprint(shape: LiquidBodyShape, x: number, z: number): boolean {
  if (shape.shape === "basin") {
    return x >= shape.x0 && x <= shape.x1 && z >= shape.z0 && z <= shape.z1;
  }
  const dx = x - shape.cx, dz = z - shape.cz;
  return dx * dx + dz * dz <= shape.radius * shape.radius;
}

/** Basin floor depth (below y=0) at world (x,z); 0 for cylinder interiors
 *  (their floorY is explicit). */
export function floorYAt(shape: LiquidBodyShape, x: number, _z: number): number {
  if (shape.shape === "basin") {
    const u = (x - shape.x0) / (shape.x1 - shape.x0);
    return -shape.depthAt(Math.min(1, Math.max(0, u)));
  }
  return shape.floorY;
}

export interface LiquidSample {
  body: LiquidBodyDef;
  kind: LiquidKindDef;
  /** Surface height (world y). */
  surfaceY: number;
  /** How far `y` is below the surface (negative = above the surface). */
  depth: number;
}

/** Sample the liquid body containing point (x,y,z), or null. A point counts
 *  as inside when it's in the footprint and below the surface (the floor is
 *  not checked — props below the floor are falling out anyway). */
export function liquidAt(
  x: number, y: number, z: number,
  bodies: LiquidBodyDef[] = SANDBOX_LIQUID_BODIES,
): LiquidSample | null {
  for (let i = 0; i < bodies.length; i++) {
    const body = bodies[i];
    if (!inFootprint(body.shape, x, z)) continue;
    const surfaceY = body.shape.surfaceY;
    const depth = surfaceY - y;
    if (depth > 0) return { body, kind: liquidKind(body.kind), surfaceY, depth };
  }
  return null;
}

/** Distance (m) from (x,z) to the nearest liquid-surface edge inside the
 *  footprint — i.e. to a wall/rim the player could climb over. For basins the
 *  water wall sits `wallInset` inside the hole rect; for cylinders it's the
 *  inner wall radius. */
export function edgeDistAt(shape: LiquidBodyShape, x: number, z: number): number {
  if (shape.shape === "basin") {
    const d = Math.min(x - shape.x0, shape.x1 - x, z - shape.z0, shape.z1 - z);
    return Math.max(0, d - shape.wallInset);
  }
  return Math.max(0, shape.radius - Math.hypot(x - shape.cx, z - shape.cz));
}

/** Unit XZ direction from (x,z) toward the nearest liquid-surface edge —
 *  the way the player must swim to reach a rim they can vault over. */
export function edgeDirAt(shape: LiquidBodyShape, x: number, z: number): [number, number] {
  if (shape.shape === "basin") {
    const dW = x - shape.x0, dE = shape.x1 - x, dN = z - shape.z0, dS = shape.z1 - z;
    const m = Math.min(dW, dE, dN, dS);
    if (m === dW) return [-1, 0];
    if (m === dE) return [1, 0];
    if (m === dN) return [0, -1];
    return [0, 1];
  }
  const dx = x - shape.cx, dz = z - shape.cz;
  const d = Math.hypot(dx, dz) || 1;
  return [dx / d, dz / d];
}

/** Swim-assist info for the character motor: the liquid under the player's
 *  feet and its surface height. `inWater` is true once the feet dip below the
 *  surface (matches the motor's env contract). `edgeDist`/`edgeDir` locate the
 *  nearest rim — the motor's vault-out only fires near an edge the player is
 *  actually swimming toward. */
export function swimEnvAt(
  x: number, feetY: number, z: number,
  bodies: LiquidBodyDef[] = SANDBOX_LIQUID_BODIES,
): { inWater: boolean; waterHeight: number; kind: LiquidKindDef | null; edgeDist: number; edgeDir: [number, number] | null } {
  const s = liquidAt(x, feetY + 0.4, z, bodies);
  if (!s) return { inWater: false, waterHeight: 0, kind: null, edgeDist: Infinity, edgeDir: null };
  return {
    inWater: true, waterHeight: s.surfaceY, kind: s.kind,
    edgeDist: edgeDistAt(s.body.shape, x, z),
    edgeDir: edgeDirAt(s.body.shape, x, z),
  };
}
