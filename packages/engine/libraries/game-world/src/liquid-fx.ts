// ============================================================================
// LiquidFX — renderer side of the hazard/liquid feature set.
//
// Owns three draw families:
//   1. Scenery — vertex-colored lit meshes (basin walls/floor/coping, round
//      pool shell) built from the same defs the sim collides against.
//   2. Liquid surfaces — a grid per body; "fake" mode displaces procedurally
//      in the vertex shader, "sim" mode samples a CPU wave-equation
//      heightfield driven by splash/explosion events.
//   3. Particles — instanced camera-facing (or flat) billboards: splash
//      droplets, fire, smoke/steam, electric sparks, explosion flash + ring.
//
// The sim is authoritative for state (burn flags live in the SAB, events carry
// splashes/explosions); this module is purely visual.
// ============================================================================

import { ENT } from "@downdraft/engine";
import {
    LIQUID_KINDS, LIQUID_PATTERN_ID, liquidKind,
    type LiquidBodyDef, type LiquidKindDef, type LiquidKindId,
} from "./liquids";
import {
    buildBasinMesh, buildRoundPoolMesh, buildSurfaceGrid,
    type BuiltMesh, type SurfaceGrid,
} from "./pool-geometry";
import { WaveGrid } from "./wave-grid";
import type { ExplosionData, LiquidElectrifiedData, LiquidSplashData } from "./types";
import { ENT_DATA, PropFlags } from "./types";

// ── Minimal structural views (avoid importing renderer internals) ────────────
export interface EntitySlotView { u32: Uint32Array<ArrayBufferLike>; f32: Float32Array<ArrayBufferLike>; }
export interface EntityReader {
  getEntityCount(): number;
  getEntitySlotDirect(i: number): EntitySlotView;
}
export interface FireLight { position: [number, number, number]; color: [number, number, number]; intensity: number; radius: number; }

// ── Shared WGSL chunks ────────────────────────────────────────────────────────
const LIGHTING_WGSL = /* wgsl */ `
struct FrameLighting {
  sunDir: vec3f,
  ambientIntensity: f32,
  sunColor: vec3f,
  pointLightCount: u32,
  skyAmbient: vec3f,
  _pad0: u32,
  groundAmbient: vec3f,
  _pad1: u32,
  pointLights: array<vec4f, 16>,
};
`;

const SHADOW_WGSL = /* wgsl */ `
struct ShadowUniforms {
  lightVP: mat4x4f,
  texelSize: f32,
  bias: f32,
  normalBias: f32,
  shadowStrength: f32,
};

fn pcfShadow(worldPos: vec3f, N: vec3f, shadowU: ShadowUniforms, shadowMap: texture_depth_2d, shadowSampler: sampler_comparison) -> f32 {
  let shadowCoord = shadowU.lightVP * vec4f(worldPos, 1.0);
  let shadowUV = vec2f(
    shadowCoord.x / shadowCoord.w * 0.5 + 0.5,
    1.0 - (shadowCoord.y / shadowCoord.w * 0.5 + 0.5),
  );
  let shadowDepth = shadowCoord.z / shadowCoord.w;
  if (shadowUV.x < 0.0 || shadowUV.x > 1.0 || shadowUV.y < 0.0 || shadowUV.y > 1.0) {
    return 1.0;
  }
  let lightDir = vec3f(0.577, -0.577, 0.577); // slope bias only needs a dir
  let slopeScale = clamp(1.0 - dot(N, lightDir), 0.0, 1.0);
  let adjustedBias = shadowU.bias + shadowU.normalBias * slopeScale;
  var shadow = 0.0;
  let texel = shadowU.texelSize;
  for (var y = -1; y <= 1; y++) {
    for (var x = -1; x <= 1; x++) {
      let offset = vec2f(f32(x), f32(y)) * texel;
      shadow += textureSampleCompareLevel(shadowMap, shadowSampler, shadowUV + offset, shadowDepth - adjustedBias);
    }
  }
  shadow = shadow / 9.0;
  return mix(1.0, shadow, shadowU.shadowStrength);
}
`;

// Scenery shader: vertex-colored Lambert + hemisphere ambient + PCF shadow +
// point lights + distance fog (same look as the ground shader).
const SCENERY_SHADER = /* wgsl */ `
struct Uniforms {
  viewProj: mat4x4f,
  cameraPos: vec3f,
  time: f32,
};
@group(0) @binding(0) var<uniform> u: Uniforms;
${LIGHTING_WGSL}
@group(1) @binding(0) var<uniform> lighting: FrameLighting;
${SHADOW_WGSL}
@group(2) @binding(0) var<uniform> shadowU: ShadowUniforms;
@group(2) @binding(1) var shadowMap: texture_depth_2d;
@group(2) @binding(2) var shadowSampler: sampler_comparison;

struct VOut {
  @builtin(position) clip: vec4f,
  @location(0) worldPos: vec3f,
  @location(1) normal: vec3f,
  @location(2) color: vec3f,
};

@vertex
fn vs(@location(0) pos: vec3f, @location(1) nrm: vec3f, @location(2) col: vec3f) -> VOut {
  var out: VOut;
  out.clip = u.viewProj * vec4f(pos, 1.0);
  out.worldPos = pos;
  out.normal = nrm;
  out.color = col;
  return out;
}

@fragment
fn fs(in: VOut) -> @location(0) vec4f {
  let N = normalize(in.normal);
  let sunDir = normalize(lighting.sunDir);
  let sunShadow = pcfShadow(in.worldPos, N, shadowU, shadowMap, shadowSampler);
  let diffuse = max(dot(N, sunDir), 0.0) * lighting.sunColor * sunShadow;
  let hemiMix = N.y * 0.5 + 0.5;
  let hemisphere = mix(lighting.groundAmbient, lighting.skyAmbient, hemiMix);
  var lit = in.color * (hemisphere * lighting.ambientIntensity + diffuse);
  let plCount = lighting.pointLightCount;
  for (var i = 0u; i < plCount; i++) {
    let pl0 = lighting.pointLights[i * 2u];
    let pl1 = lighting.pointLights[i * 2u + 1u];
    let L = pl0.xyz - in.worldPos;
    let dist = length(L);
    if (dist < pl0.w) {
      let atten = 1.0 / (1.0 + dist * dist / (pl0.w * pl0.w));
      lit += in.color * pl1.xyz * pl1.w * atten * max(dot(N, normalize(L)), 0.0);
    }
  }
  let camDist = length(in.worldPos.xz - u.cameraPos.xz);
  let fog = clamp(1.0 - camDist / 400.0, 0.0, 1.0);
  return vec4f(mix(lighting.skyAmbient, lit, fog), 1.0);
}
`;

// Depth-only variant for the shadow map (lightVP * pos).
const SCENERY_DEPTH_SHADER = /* wgsl */ `
struct Uniforms { lightVP: mat4x4f };
@group(0) @binding(0) var<uniform> u: Uniforms;
@vertex
fn vs(@location(0) pos: vec3f) -> @builtin(position) vec4f {
  return u.lightVP * vec4f(pos, 1.0);
}
`;

// Liquid surface shader. Grid verts carry (u, v, mask); the vertex shader maps
// uv→world XZ inside the body rect, displaces y by procedural waves (fake
// mode) or the CPU wave heightfield (sim mode), and derives a normal.
const LIQUID_SHADER = /* wgsl */ `
struct Uniforms {
  viewProj: mat4x4f,          // 64
  cameraPos: vec3f,           // 76
  time: f32,                  // 80
  rect: vec4f,                // 96  — x0,z0,x1,z1
  paramsA: vec4f,             // 112 — surfaceY, waveAmp, waveSpeed, mode(0 fake/1 sim)
  colorA: vec4f,              // 128 — rgb + opacity
  deepA: vec4f,               // 144 — rgb + bump
  emissA: vec4f,              // 160 — rgb + charge
  misc: vec4f,                // 176 — gridNx, gridNz, pattern, foam
  extra: vec4f,               // 192 — x: gloss (spec/reflection strength)
};
@group(0) @binding(0) var<uniform> u: Uniforms;
@group(0) @binding(1) var heightTex: texture_2d<f32>;
${LIGHTING_WGSL}
@group(1) @binding(0) var<uniform> lighting: FrameLighting;

struct VOut {
  @builtin(position) clip: vec4f,
  @location(0) worldPos: vec3f,
  @location(1) normal: vec3f,
  @location(2) mask: f32,
  @location(3) crest: f32,
  @location(4) uv: vec2f,
};

// Procedural micro-waves — also layered on top of the sim heightfield so sim
// surfaces aren't perfectly mirror-flat between cells.
fn fakeWave(x: f32, z: f32, t: f32) -> f32 {
  return (sin(x * 1.7 + t * 2.1) + sin(z * 2.3 - t * 1.7) + sin((x + z) * 0.9 + t * 1.3)) / 3.0;
}

fn heightAtCell(ix: i32, iz: i32) -> f32 {
  return textureLoad(heightTex, vec2i(ix, iz), 0).r;
}

@vertex
fn vs(@location(0) uvMask: vec3f) -> VOut {
  var out: VOut;
  let uv = uvMask.xy;
  let mask = uvMask.z;
  let wx = mix(u.rect.x, u.rect.z, uv.x);
  let wz = mix(u.rect.y, u.rect.w, uv.y);
  let surfaceY = u.paramsA.x;
  let amp = u.paramsA.y;
  let spd = u.paramsA.z;
  let mode = u.paramsA.w;
  let t = u.time;

  var h = 0.0;
  var dhdx = 0.0;
  var dhdz = 0.0;
  let famp = amp * 0.6; // micro-waves are a fraction of the kind's amplitude
  // Procedural layer (always — gives sim surfaces micro detail).
  h += fakeWave(wx * 1.3, wz * 1.3, t * spd) * famp;
  dhdx += cos(wx * 1.3 * 1.7 + t * spd * 2.1) * 1.3 * 1.7 * famp / 3.0
        + cos((wx + wz) * 1.3 * 0.9 + t * spd * 1.3) * 1.3 * 0.9 * famp / 3.0;
  dhdz += cos(wz * 1.3 * 2.3 - t * spd * 1.7) * 1.3 * 2.3 * famp / 3.0
        + cos((wx + wz) * 1.3 * 0.9 + t * spd * 1.3) * 1.3 * 0.9 * famp / 3.0;

  if (mode > 0.5) {
    // Sim mode: heightfield texture lookup at the grid cell.
    let gx = u.misc.x;
    let gz = u.misc.y;
    let ix = i32(uv.x * gx);
    let iz = i32(uv.y * gz);
    let hs = heightAtCell(ix, iz);
    h += hs;
    // Central differences for the normal.
    let hx1 = heightAtCell(min(ix + 1, i32(gx)), iz);
    let hx0 = heightAtCell(max(ix - 1, 0), iz);
    let hz1 = heightAtCell(ix, min(iz + 1, i32(gz)));
    let hz0 = heightAtCell(ix, max(iz - 1, 0));
    let cellW = (u.rect.z - u.rect.x) / gx;
    let cellD = (u.rect.w - u.rect.y) / gz;
    dhdx += (hx1 - hx0) / (2.0 * cellW);
    dhdz += (hz1 - hz0) / (2.0 * cellD);
  }

  let y = surfaceY + h * mask;
  out.clip = u.viewProj * vec4f(wx, y, wz, 1.0);
  out.worldPos = vec3f(wx, y, wz);
  out.normal = normalize(vec3f(-dhdx, 1.0, -dhdz));
  out.mask = mask;
  out.crest = h;
  out.uv = uv;
  return out;
}

fn hash12(p: vec2f) -> f32 {
  var p3 = fract(vec3f(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}

// 2D voronoi — static feature points so the cell borders never shimmer.
// Returns (F1, edge, F3-F1): distance to the nearest site, the true
// perpendicular distance to the voronoi edge (from the bisector of the two
// nearest sites — uniform seam width, no flare where F1≈F2≈F3), and a
// junction measure. Motion comes from the shading (heat pulse, bubbles),
// not from moving borders.
fn voro(p: vec2f) -> vec3f {
  let ip = floor(p);
  let fp = fract(p);
  var f1 = 8.0;
  var f2 = 8.0;
  var f3 = 8.0;
  var s1 = vec2f(0.0);
  var s2 = vec2f(0.0);
  for (var j = -1; j <= 1; j++) {
    for (var i = -1; i <= 1; i++) {
      let g = vec2f(f32(i), f32(j));
      let seed = ip + g;
      let sp = g + vec2f(hash12(seed), hash12(seed + vec2f(17.31, 41.7)));
      let d = length(sp - fp);
      if (d < f1) { f3 = f2; f2 = f1; f1 = d; s2 = s1; s1 = sp; }
      else if (d < f2) { f3 = f2; f2 = d; s2 = sp; }
      else if (d < f3) { f3 = d; }
    }
  }
  // Distance to the perpendicular bisector of sites s1/s2 — the actual
  // voronoi edge for this pixel's cell pair.
  let edge = max((f2 * f2 - f1 * f1) / (2.0 * max(length(s2 - s1), 0.01)), 0.0);
  return vec3f(f1, edge, f3 - f1);
}

// Value noise + fbm — drives the per-fragment surface detail (albedo
// marbling, detail normals, pattern masks, foam breakup).
fn vnoise(p: vec2f) -> f32 {
  let i = floor(p);
  let f = fract(p);
  let w = f * f * (3.0 - 2.0 * f);
  return mix(
    mix(hash12(i), hash12(i + vec2f(1.0, 0.0)), w.x),
    mix(hash12(i + vec2f(0.0, 1.0)), hash12(i + vec2f(1.0, 1.0)), w.x),
    w.y,
  );
}

fn fbm(p: vec2f) -> f32 {
  var v = 0.0;
  var a = 0.5;
  var q = p;
  for (var i = 0; i < 4; i++) {
    v += a * vnoise(q);
    q = q * 2.03 + vec2f(19.7, 7.3);
    a *= 0.5;
  }
  return v;
}

@fragment
fn fs(in: VOut) -> @location(0) vec4f {
  if (in.mask < 0.5) { discard; }
  let V = normalize(u.cameraPos - in.worldPos);
  let sunDir = normalize(lighting.sunDir);
  let emissMax = max(u.emissA.r, max(u.emissA.g, u.emissA.b));
  let style = u.misc.z;
  let foamAmt = u.misc.w;
  let bump = u.deepA.w;
  let gloss = u.extra.x;
  let t = u.time;
  let spd = u.paramsA.z;
  let p = in.worldPos.xz;

  // Two scrolling fbm fields — surfA modulates albedo and perturbs the
  // normal (fine ripple detail the ~0.3 m vertex grid can't express);
  // surfB interferes with it for sparkle filaments.
  let drift = vec2f(t * (0.3 + spd * 0.4), -t * (0.2 + spd * 0.25));
  let nA = p * 2.4 + drift;
  let nB = p * 5.3 - drift * 1.7 + vec2f(11.7, 4.3);
  let surfA = fbm(nA);
  let surfB = fbm(nB);

  var N = normalize(in.normal);
  if (bump > 0.001) {
    let e = 0.14;
    let gx = fbm(nA + vec2f(e, 0.0)) - surfA;
    let gz = fbm(nA + vec2f(0.0, e)) - surfA;
    N = normalize(N + vec3f(-gx, 0.0, -gz) * (bump * 3.0));
  }

  let fresnel = pow(1.0 - max(dot(N, V), 0.0), 3.0) * 0.55 + 0.15;
  var col = mix(u.deepA.rgb, u.colorA.rgb, fresnel + in.crest * 2.0);
  // Marbling — every liquid gets gentle albedo variation.
  col *= 0.82 + 0.36 * surfA;

  // Per-kind surface pattern (glowMul gates the generic emissive add so
  // crust cracks can out-glow the plates between them).
  var glowMul = 1.0;
  var specMul = 1.0;
  if (style < 0.5) {
    // Water — caustic-like filaments where the two noise fields cross.
    let caus = pow(clamp(1.0 - abs(surfA - surfB) * 3.4, 0.0, 1.0), 7.0);
    col += lighting.sunColor * caus * 0.5;
  } else if (style < 1.5) {
    {
      // Cobble bed — rounded rock domes bulging out of the melt; crevices
      // between cells glow hottest (voronoi borders). The F1 gradient is
      // folded into the normal so the bumps read as relief under the sun.
      // The voronoi partition is static — motion comes from a slow heat
      // pulse and the gas bubbles, so the borders can't shimmer.
      let vp = p * 1.7;
      let v = voro(vp);
      let grain = fbm(p * 11.0 + vec2f(t * 0.4, -t * 0.3));
      let dome = clamp(1.0 - v.x * 1.15, 0.0, 1.0);
      // v.y is the true perpendicular distance to the cell edge — a soft
      // band gives a broad molten seam with no aliasing shimmer.
      let gap = 1.0 - smoothstep(0.0, 0.06, v.y);
      let e = 0.05;
      let gx = (voro(vp + vec2f(e, 0.0)).x - v.x) / e;
      let gz = (voro(vp + vec2f(0.0, e)).x - v.x) / e;
      // F1's gradient is discontinuous at cell borders — attenuate the dome
      // relief at the seam so the normal doesn't flip as borders drift.
      N = normalize(N + vec3f(gx, 0.0, gz) * 0.55 * (1.0 - gap * 0.7));
      // Slow heat pulse keeps the static seams breathing; a traveling wave
      // running dome-center → seam (v.x) reads as molten flow pushing
      // toward the crevices.
      let pulse = 0.6 + 0.7 * fbm(p * 2.3 + vec2f(-t * 0.5, t * 0.4));
      let flow = 0.8 + 0.45 * sin(v.x * 11.0 - t * 2.6 + grain * 5.0);

      // Matte dark-red rock — domes shade dark toward the crevice so each
      // cell reads as a rounded lump, not a flat blob. Grit: mid-frequency
      // mottling + tiny pores and bright mineral specks break up the smooth
      // cartoon look.
      var rock = u.deepA.rgb * (0.12 + 0.55 * dome * dome) * (0.7 + 0.5 * grain)
               + vec3f(0.07, 0.01, 0.004);
      let grit = fbm(p * 27.0 + vec2f(grain * 1.5, -grain));
      let pore = vnoise(p * 58.0);
      rock *= 0.78 + 0.5 * grit;
      rock -= vec3f(0.07, 0.03, 0.01) * step(0.88, pore);
      rock += vec3f(0.30, 0.14, 0.05) * step(0.955, pore);
      // Heat bleeds up from the gap into the rock's lower edge.
      rock += vec3f(0.9, 0.28, 0.05) * smoothstep(0.4, 0.8, gap + 0.1) * (1.0 - dome) * 0.45;

      col = mix(rock, vec3f(1.0, 0.45, 0.06) * pulse * flow, gap);
      // White-hot core stays a hairline along the edge.
      let core = 1.0 - smoothstep(0.0, 0.012, v.y);
      col += vec3f(1.0, 0.82, 0.38) * pow(core, 3.0) * 0.75;
      // Triple junctions (F1≈F2≈F3) get a small contained hot node instead
      // of the flared bowtie the raw F2-F1 band produced.
      col += vec3f(1.0, 0.7, 0.3) * pow(1.0 - smoothstep(0.0, 0.05, v.z), 2.0) * 0.45;

      // Molten blisters — a sparse grid of spawn cells; each lives one
      // cycle: a hot bulge swells, whitens at its peak, then sinks back.
      // The 3×3 neighborhood is tested so a blister that crosses a cell
      // edge isn't sliced by the grid boundary.
      var bubIn = 0.0;
      var bubCore = 0.0;
      var bnx = 0.0;
      var bnz = 0.0;
      let big = floor(p * 6.0);
      for (var bj = -1; bj <= 1; bj++) {
        for (var bi = -1; bi <= 1; bi++) {
          let cell = big + vec2f(f32(bi), f32(bj));
          let s1 = hash12(cell);
          let s2 = hash12(cell + vec2f(19.7, 41.3));
          // Epoch-random spawning: time is quantized into ~1.4s epochs and a
          // per-(cell, epoch) hash decides whether a bubble fires. Low odds
          // → long irregular gaps between events instead of a fixed cycle.
          let et = t * (0.45 + s1 * 0.3);
          let epoch = floor(et);
          let ph = fract(et);
          let sE = hash12(cell + vec2f(epoch * 0.137 + s2 * 5.0, epoch * 0.291));
          let ctr = cell + vec2f(0.2, 0.2) + vec2f(0.6, 0.6) * vec2f(s1, sE);
          let dd = length(p * 6.0 - ctr) / 6.0;
          let rr = 0.02 + ph * 0.09;
          // Rare spawns (~1% of cell-epochs ≈ minutes between events per
          // spot); the s2 term makes a few cells permanently "gassier"
          // than others. Intensity is biased into the hot seams — gas
          // nucleates where the melt is exposed, not on the cold caps.
          let gate = step(sE, 0.008 + 0.03 * s2);
          let on = gate * (0.06 + 0.94 * gap)
                 * smoothstep(0.0, 0.15, ph) * (1.0 - smoothstep(0.7, 1.0, ph));
          // Filled soft-edged bulge — a swelling hot spot, not a ripple.
          let d01 = dd / max(rr, 0.001);
          let disk = (1.0 - smoothstep(0.55, 1.0, d01)) * on;
          if (disk > bubIn) {
            bubIn = disk;
            let dir = normalize(p * 6.0 - ctr + vec2f(0.001));
            bnx = dir.x; bnz = dir.y;
          }
          bubCore = max(bubCore, (1.0 - smoothstep(0.0, 0.45, d01)) * on);
        }
      }
      // Blister is a raised hot bulge: molten body, white-hot core at peak,
      // outward normal tilt at its flanks for the dome relief.
      col += vec3f(0.95, 0.42, 0.08) * bubIn * 0.6;
      col += vec3f(1.0, 0.78, 0.32) * bubCore * 0.9;
      N = normalize(N + vec3f(bnx, 0.0, bnz) * bubIn * (1.0 - bubIn) * 1.6);

      // Emissivity follows heat: white cores >> orange seams >> red rock.
      glowMul = pow(gap, 2.0) * 2.0 * pulse * flow + bubIn * 1.6 + bubCore * 1.0 + 0.05;
      // Self-emissive rock takes no specular at all.
      specMul = 0.0;
    }
  } else if (style < 2.5) {
    // Bubbles — rising froth dots that brighten and pop (acid).
    let bub = vnoise(p * 5.5 + vec2f(surfA * 2.0, -t * (0.5 + spd * 0.5)));
    let pop = smoothstep(0.78, 0.95, bub) * (0.6 + 0.4 * sin(t * 9.0 + surfB * 30.0));
    col += (u.colorA.rgb * 0.8 + u.emissA.rgb) * pop;
  } else {
    // Swirl — slow marbled streaks with a warm sheen (tar/honey/soup).
    // Drift scales with the kind's waveSpeed so tar barely creeps.
    let drift2 = t * (0.015 + spd * 0.3);
    let sw = fbm(p * vec2f(1.4, 4.0) + vec2f(drift2, drift2 * 0.35));
    col *= 0.68 + 0.64 * sw;
    // Matte kinds shouldn't get a sheen highlight at all.
    col += vec3f(1.0, 0.95, 0.8) * pow(sw, 6.0) * 0.12 * gloss;
  }

  // Sky reflection at grazing angles, tinted toward the liquid's surface
  // color so dark/saturated kinds keep their hue (suppressed on self-lit).
  col = mix(col, lighting.skyAmbient * (0.55 + 0.7 * u.colorA.rgb), fresnel * 0.42 * (1.0 - clamp(emissMax * 2.0, 0.0, 1.0)) * gloss);

  // Sun specular — glossy (low-bump) surfaces get a hotter highlight.
  let R = reflect(-sunDir, N);
  col += pow(max(dot(R, V), 0.0), 220.0) * lighting.sunColor * 0.9 * clamp(1.3 - bump, 0.4, 1.15) * specMul * gloss;

  // Emissive (lava/acid glow) — crests glow brighter.
  col += u.emissA.rgb * (0.6 + in.crest * 3.0) * glowMul;

  // Electrified shimmer: sparse sparkling cells while charge > 0.
  let charge = u.emissA.w;
  if (charge > 0.02) {
    let cell = floor(in.worldPos.xz * 8.0);
    let spark = step(0.965, hash12(cell + floor(u.time * 24.0)));
    col += vec3f(0.5, 0.85, 1.0) * spark * charge * 2.0;
  }

  // Emissive liquids read opaque — molten/glowing surfaces don't blend
  // away; opacity = 1.0 means truly opaque, no fresnel falloff.
  var alpha = clamp(u.colorA.a * (0.7 + fresnel * 0.55) + emissMax * 0.4 + step(0.999, u.colorA.a), 0.0, 1.0);

  // Foam — a noise-broken lather ring at the rim (edge distance in meters;
  // the cylinder's circular rim rides the interpolated mask ramp) plus
  // whitecaps on tall sim-wave crests.
  if (foamAmt > 0.01) {
    let size = vec2f(u.rect.z - u.rect.x, u.rect.w - u.rect.y);
    let edgeW = min(min(in.uv.x, 1.0 - in.uv.x) * size.x, min(in.uv.y, 1.0 - in.uv.y) * size.y);
    let rim = min(edgeW, in.mask * 1.8);
    let band = 1.0 - smoothstep(0.0, 0.4, rim);
    let foamN = fbm(p * 6.0 + vec2f(t * 0.5, -t * 0.35));
    var foam = band * smoothstep(0.32, 0.72, foamN + band * 0.5);
    foam += smoothstep(0.05, 0.16, in.crest) * smoothstep(0.45, 0.8, foamN) * 0.6;
    foam = clamp(foam * foamAmt, 0.0, 1.0);
    col = mix(col, vec3f(0.93, 0.96, 0.97), foam * 0.85);
    alpha = min(1.0, alpha + foam * 0.2);
  }
  return vec4f(col, alpha);
}
`;

// Billboard particles. Instance layout: pos(vec3) size(1) color(vec4)
// misc(vec4: flags.flat, flags.ring, rot, seed) = 48 bytes.
const PARTICLE_SHADER = /* wgsl */ `
struct Uniforms {
  viewProj: mat4x4f,
  camRight: vec3f,
  _p0: f32,
  camUp: vec3f,
  _p1: f32,
};
@group(0) @binding(0) var<uniform> u: Uniforms;
struct Particle {
  pos: vec3f,
  size: f32,
  color: vec4f,
  misc: vec4f, // x: flat(1)/billboard(0), y: ring(1)/disc(0), z: rot, w: unused
};
@group(0) @binding(1) var<storage, read> particles: array<Particle>;

struct VOut {
  @builtin(position) clip: vec4f,
  @location(0) uv: vec2f,
  @location(1) color: vec4f,
  @location(2) ring: f32,
};

@vertex
fn vs(@builtin(vertex_index) vi: u32, @builtin(instance_index) ii: u32) -> VOut {
  let p = particles[ii];
  // Two triangles: (0,0)(1,0)(1,1)(0,0)(1,1)(0,1) mapped to ±0.5 corners.
  var corner = array<vec2f, 6>(
    vec2f(-0.5, -0.5), vec2f(0.5, -0.5), vec2f(0.5, 0.5),
    vec2f(-0.5, -0.5), vec2f(0.5, 0.5), vec2f(-0.5, 0.5),
  )[vi];
  let cr = cos(p.misc.z);
  let sr = sin(p.misc.z);
  corner = vec2f(corner.x * cr - corner.y * sr, corner.x * sr + corner.y * cr);
  var world: vec3f;
  if (p.misc.x > 0.5) {
    // Flat quad in the XZ plane (shockwave rings / ripples).
    world = p.pos + vec3f(corner.x * p.size, 0.0, corner.y * p.size);
  } else {
    world = p.pos + (u.camRight * corner.x + u.camUp * corner.y) * p.size;
  }
  var out: VOut;
  out.clip = u.viewProj * vec4f(world, 1.0);
  out.uv = corner + 0.5;
  out.color = p.color;
  out.ring = p.misc.y;
  return out;
}

@fragment
fn fs(in: VOut) -> @location(0) vec4f {
  let d = length(in.uv - 0.5) * 2.0;
  var a: f32;
  if (in.ring > 0.5) {
    // Thin ring band that thins as it expands.
    a = smoothstep(0.45, 0.7, d) * (1.0 - smoothstep(0.85, 1.0, d));
  } else {
    a = 1.0 - smoothstep(0.25, 1.0, d);
  }
  return vec4f(in.color.rgb, in.color.a * a);
}
`;

// WaveGrid lives in shared/wave-grid.ts — the sim runs a matching grid per
// "sim"-mode body so floating props ride the same waves this renders.

// ── CPU particle pool ─────────────────────────────────────────────────────────
interface P {
  x: number; y: number; z: number;
  vx: number; vy: number; vz: number;
  age: number; life: number;
  s0: number; s1: number; // size start → end
  r: number; g: number; b: number; a: number;
  grav: number; drag: number;
  flat: boolean; ring: boolean; rot: number; spin: number;
  additive: boolean;
}

const PART_MAX = 4096;
const PART_STRIDE = 12; // pos3, size, color4, misc4

interface LiquidBodyFx {
  def: LiquidBodyDef;
  kind: LiquidKindDef;
  grid: SurfaceGrid;
  wave: WaveGrid | null;
  waveT: number;
  uniformBuf: GPUBuffer;
  bindGroup: GPUBindGroup;
  /** Per-portal-view uniform buffer + bind group (lazily created). Portal
   *  view passes share the frame's single submit, so per-view uniform data
   *  must live in distinct buffers — queue writeBuffer ordering can't
   *  express it on one shared buffer. */
  viewUbuf: (GPUBuffer | null)[];
  viewBg: (GPUBindGroup | null)[];
  indexCount: number;
  vertexBuf: GPUBuffer;
  indexBuf: GPUBuffer;
  heightTex: GPUTexture | null;
  /** Electrified shimmer level (decays). */
  charge: number;
}

export class LiquidFX {
  private device: GPUDevice;
  private format: GPUTextureFormat;
  private depthFormat: GPUTextureFormat;
  private lightingBuf: GPUBuffer;
  private shadowBuf: GPUBuffer | null;
  private shadowView: GPUTextureView | null;
  private shadowSampler: GPUSampler | null;

  // Scenery
  private sceneryPipeline: GPURenderPipeline | null = null;
  private sceneryDepthPipeline: GPURenderPipeline | null = null;
  private sceneryMeshes: Array<{ vb: GPUBuffer; ib: GPUBuffer; count: number }> = [];
  private sceneryUbuf: GPUBuffer | null = null;
  private sceneryBg: GPUBindGroup | null = null;
  private sceneryLightBg: GPUBindGroup | null = null;
  private sceneryShadowBg: GPUBindGroup | null = null;
  private sceneryDepthUbuf: GPUBuffer | null = null;
  private sceneryDepthBg: GPUBindGroup | null = null;

  // Liquid surfaces
  private liquidPipeline: GPURenderPipeline | null = null;
  private liquidUbuf: GPUBuffer | null = null; // per-frame shared viewProj/cam
  private liquidLightBg: GPUBindGroup | null = null;
  private bodies: LiquidBodyFx[] = [];

  // Particles
  private partPipelineAdd: GPURenderPipeline | null = null;
  private partPipelineAlpha: GPURenderPipeline | null = null;
  private partUbuf: GPUBuffer | null = null;
  private partSBuf: GPUBuffer | null = null;
  private partBg: GPUBindGroup | null = null;
  /** Per-portal-view copies of the view-dependent uniform buffers/bind
   *  groups (portal view passes encode into the frame's shared encoder).
   *  Index = view - 1 (view 0 = main uses the shared fields above). */
  private viewSceneryRes: ({ ubuf: GPUBuffer; bg: GPUBindGroup } | null)[] = [null, null];
  private viewPartRes: ({ ubuf: GPUBuffer; bg: GPUBindGroup } | null)[] = [null, null];
  private particles: P[] = [];
  private _partData = new Float32Array(PART_MAX * PART_STRIDE);

  private dummyHeightTex: GPUTexture | null = null;
  private time = 0;
  /** Crust-pattern shader variant (0-3) — dev preview switcher, MCP-drivable. */



  constructor(
    device: GPUDevice,
    format: GPUTextureFormat,
    depthFormat: GPUTextureFormat,
    lightingBuf: GPUBuffer,
    shadowRes?: { buf: GPUBuffer; view: GPUTextureView; sampler: GPUSampler } | null,
    defs: LiquidBodyDef[] = [],
  ) {
    this.device = device;
    this.format = format;
    this.depthFormat = depthFormat;
    this.lightingBuf = lightingBuf;
    this.shadowBuf = shadowRes?.buf ?? null;
    this.shadowView = shadowRes?.view ?? null;
    this.shadowSampler = shadowRes?.sampler ?? null;
    this.buildPipelines();
    this.buildBodies(defs);
  }

  /** Release all GPU resources (renderer teardown / HMR). */
  dispose(): void {
    for (let i = 0; i < this.sceneryMeshes.length; i++) {
      this.sceneryMeshes[i].vb.destroy(); this.sceneryMeshes[i].ib.destroy();
    }
    this.sceneryMeshes = [];
    for (let i = 0; i < this.bodies.length; i++) {
      const b = this.bodies[i];
      b.vertexBuf.destroy(); b.indexBuf.destroy(); b.uniformBuf.destroy();
      for (const v of b.viewUbuf.values()) v?.destroy();
      b.heightTex?.destroy();
    }
    this.bodies = [];
    this.sceneryUbuf?.destroy(); this.sceneryUbuf = null;
    this.sceneryDepthUbuf?.destroy(); this.sceneryDepthUbuf = null;
    this.liquidUbuf?.destroy(); this.liquidUbuf = null;
    this.partUbuf?.destroy(); this.partUbuf = null;
    this.partSBuf?.destroy(); this.partSBuf = null;
    this.dummyHeightTex?.destroy(); this.dummyHeightTex = null;
    for (const r of this.viewSceneryRes.values()) r?.ubuf.destroy();
    for (const r of this.viewPartRes.values()) r?.ubuf.destroy();
    this.viewSceneryRes = [null, null]; this.viewPartRes = [null, null];
    this.sceneryPipeline = null; this.sceneryDepthPipeline = null;
    this.liquidPipeline = null; this.partPipelineAdd = null; this.partPipelineAlpha = null;
    this.sceneryBg = null; this.sceneryLightBg = null; this.sceneryShadowBg = null;
    this.sceneryDepthBg = null; this.liquidLightBg = null; this.partBg = null;
    this.particles = [];
  }

  // ── Pipelines ─────────────────────────────────────────────────────────────

  private buildPipelines(): void {
    const device = this.device;
    const depthStencil: GPUDepthStencilState = {
      format: this.depthFormat, depthWriteEnabled: true, depthCompare: "less",
    };

    // Scenery (opaque, vertex-colored, lit).
    {
      this.sceneryUbuf = device.createBuffer({ label: "scenery-u", size: 96, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
      const shader = device.createShaderModule({ label: "scenery", code: SCENERY_SHADER });
      this.sceneryPipeline = device.createRenderPipeline({
        label: "scenery", layout: "auto",
        vertex: {
          module: shader, entryPoint: "vs",
          buffers: [{
            arrayStride: 36,
            attributes: [
              { shaderLocation: 0, offset: 0, format: "float32x3" },
              { shaderLocation: 1, offset: 12, format: "float32x3" },
              { shaderLocation: 2, offset: 24, format: "float32x3" },
            ],
          }],
        },
        fragment: { module: shader, entryPoint: "fs", targets: [{ format: this.format }] },
        primitive: { topology: "triangle-list", cullMode: "none" },
        depthStencil,
      });
      this.sceneryBg = device.createBindGroup({
        label: "scenery-bg", layout: this.sceneryPipeline.getBindGroupLayout(0),
        entries: [{ binding: 0, resource: { buffer: this.sceneryUbuf } }],
      });
      this.sceneryLightBg = device.createBindGroup({
        label: "scenery-light", layout: this.sceneryPipeline.getBindGroupLayout(1),
        entries: [{ binding: 0, resource: { buffer: this.lightingBuf } }],
      });
      if (this.shadowBuf && this.shadowView && this.shadowSampler) {
        this.sceneryShadowBg = device.createBindGroup({
          label: "scenery-shadow", layout: this.sceneryPipeline.getBindGroupLayout(2),
          entries: [
            { binding: 0, resource: { buffer: this.shadowBuf } },
            { binding: 1, resource: this.shadowView },
            { binding: 2, resource: this.shadowSampler },
          ],
        });
      }
      // Shadow-map depth pipeline.
      const dshader = device.createShaderModule({ label: "scenery-depth", code: SCENERY_DEPTH_SHADER });
      this.sceneryDepthUbuf = device.createBuffer({ label: "scenery-depth-u", size: 64, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
      this.sceneryDepthPipeline = device.createRenderPipeline({
        label: "scenery-depth", layout: "auto",
        vertex: {
          module: dshader, entryPoint: "vs",
          buffers: [{ arrayStride: 36, attributes: [{ shaderLocation: 0, offset: 0, format: "float32x3" }] }],
        },
        primitive: { topology: "triangle-list", cullMode: "none" },
        depthStencil: { format: "depth32float", depthWriteEnabled: true, depthCompare: "less" },
      });
      this.sceneryDepthBg = device.createBindGroup({
        label: "scenery-depth-bg", layout: this.sceneryDepthPipeline.getBindGroupLayout(0),
        entries: [{ binding: 0, resource: { buffer: this.sceneryDepthUbuf } }],
      });
    }

    // Liquid surfaces (transparent).
    {
      this.liquidUbuf = device.createBuffer({ label: "liquid-u", size: 208, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
      // 1×1 zero heightfield for fake-mode bodies.
      this.dummyHeightTex = device.createTexture({ label: "liquid-dummy-h", size: [1, 1], format: "r32float", usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
      device.queue.writeTexture({ texture: this.dummyHeightTex }, new Float32Array([0]), { bytesPerRow: 4 }, { width: 1, height: 1 });
      const shader = device.createShaderModule({ label: "liquid", code: LIQUID_SHADER });
      // r32float heightTex is unfilterable — auto layout would demand a
      // filterable float binding. Explicit group-0 layout instead; group 1
      // reuses the scenery pipeline's auto-derived lighting layout (same
      // uniform buffer).
      const liquidBgl = device.createBindGroupLayout({
        label: "liquid-bgl",
        entries: [
          { binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: "uniform" } },
          { binding: 1, visibility: GPUShaderStage.VERTEX, texture: { sampleType: "unfilterable-float" } },
        ],
      });
      const lightingBgl = this.sceneryPipeline!.getBindGroupLayout(1);
      this.liquidPipeline = device.createRenderPipeline({
        label: "liquid",
        layout: device.createPipelineLayout({ label: "liquid-pl", bindGroupLayouts: [liquidBgl, lightingBgl] }),
        vertex: {
          module: shader, entryPoint: "vs",
          buffers: [{
            arrayStride: 12,
            attributes: [{ shaderLocation: 0, offset: 0, format: "float32x3" }],
          }],
        },
        fragment: {
          module: shader, entryPoint: "fs",
          targets: [{
            format: this.format,
            blend: {
              color: { srcFactor: "src-alpha", dstFactor: "one-minus-src-alpha", operation: "add" },
              alpha: { srcFactor: "one", dstFactor: "one-minus-src-alpha", operation: "add" },
            },
          }],
        },
        primitive: { topology: "triangle-list", cullMode: "none" },
        depthStencil: { format: this.depthFormat, depthWriteEnabled: false, depthCompare: "less" },
      });
      this.liquidLightBg = device.createBindGroup({
        label: "liquid-light", layout: lightingBgl,
        entries: [{ binding: 0, resource: { buffer: this.lightingBuf } }],
      });
    }

    // Particles — same shader, two blend modes.
    {
      this.partUbuf = device.createBuffer({ label: "part-u", size: 96, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
      this.partSBuf = device.createBuffer({ label: "part-instances", size: this._partData.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
      const shader = device.createShaderModule({ label: "particles", code: PARTICLE_SHADER });
      const mkPipeline = (blend: "add" | "alpha"): GPURenderPipeline => device.createRenderPipeline({
        label: `particles-${blend}`, layout: "auto",
        vertex: { module: shader, entryPoint: "vs" },
        fragment: {
          module: shader, entryPoint: "fs",
          targets: [{
            format: this.format,
            blend: blend === "add"
              ? {
                  color: { srcFactor: "src-alpha", dstFactor: "one", operation: "add" },
                  alpha: { srcFactor: "one", dstFactor: "one", operation: "add" },
                }
              : {
                  color: { srcFactor: "src-alpha", dstFactor: "one-minus-src-alpha", operation: "add" },
                  alpha: { srcFactor: "one", dstFactor: "one-minus-src-alpha", operation: "add" },
                },
          }],
        },
        primitive: { topology: "triangle-list" },
        depthStencil: { format: this.depthFormat, depthWriteEnabled: false, depthCompare: "less" },
      });
      this.partPipelineAdd = mkPipeline("add");
      this.partPipelineAlpha = mkPipeline("alpha");
      this.partBg = device.createBindGroup({
        label: "part-bg", layout: this.partPipelineAlpha.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: this.partUbuf } },
          { binding: 1, resource: { buffer: this.partSBuf } },
        ],
      });
    }
  }

  // ── Body + scenery construction ─────────────────────────────────────────────

  private buildBodies(defs: LiquidBodyDef[]): void {
    const device = this.device;
    // Scenery meshes (physics shapes → render meshes).
    for (let di = 0; di < defs.length; di++) {
      const def = defs[di];
      let mesh: BuiltMesh;
      if (def.shape.shape === "basin") mesh = buildBasinMesh(def.shape);
      else mesh = buildRoundPoolMesh(def.shape);
      // Interleave pos+nrm+col → 36-byte stride.
      const n = mesh.positions.length / 3;
      const interleaved = new Float32Array(n * 9);
      for (let i = 0; i < n; i++) {
        interleaved.set(mesh.positions.subarray(i * 3, i * 3 + 3), i * 9);
        interleaved.set(mesh.normals.subarray(i * 3, i * 3 + 3), i * 9 + 3);
        interleaved.set(mesh.colors.subarray(i * 3, i * 3 + 3), i * 9 + 6);
      }
      const vb = device.createBuffer({ label: `scenery-${def.id}-vb`, size: interleaved.byteLength, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST });
      device.queue.writeBuffer(vb, 0, interleaved as Float32Array<ArrayBuffer>);
      const ib = device.createBuffer({ label: `scenery-${def.id}-ib`, size: mesh.indices.byteLength, usage: GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST });
      device.queue.writeBuffer(ib, 0, mesh.indices as Uint32Array<ArrayBuffer>);
      this.sceneryMeshes.push({ vb, ib, count: mesh.indices.length });
    }

    // Liquid surfaces.
    for (let di = 0; di < defs.length; di++) {
      const def = defs[di];
      const kind = liquidKind(def.kind);
      const grid = buildSurfaceGrid(def.shape, 48, 40);
      // Vertex data: (u, v, mask).
      const nv = (grid.nx + 1) * (grid.nz + 1);
      const vdata = new Float32Array(nv * 3);
      for (let i = 0; i < nv; i++) {
        vdata[i * 3] = grid.uvs[i * 2];
        vdata[i * 3 + 1] = grid.uvs[i * 2 + 1];
        vdata[i * 3 + 2] = grid.mask[i];
      }
      const vertexBuf = device.createBuffer({ label: `liquid-${def.id}-vb`, size: vdata.byteLength, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST });
      device.queue.writeBuffer(vertexBuf, 0, vdata);
      const indexBuf = device.createBuffer({ label: `liquid-${def.id}-ib`, size: grid.indices.byteLength, usage: GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST });
      device.queue.writeBuffer(indexBuf, 0, grid.indices as Uint32Array<ArrayBuffer>);

      let wave: WaveGrid | null = null;
      let heightTex: GPUTexture | null = null;
      if (def.mode === "sim") {
        wave = new WaveGrid(grid.nx, grid.nz, grid.mask, kind.rippleDamping);
        heightTex = device.createTexture({
          label: `liquid-${def.id}-h`,
          size: [wave.texW, wave.texH],
          format: "r32float",
          usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
        });
      }

      const uniformBuf = device.createBuffer({ label: `liquid-${def.id}-u`, size: 208, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
      const bindGroup = device.createBindGroup({
        label: `liquid-${def.id}-bg`,
        layout: this.liquidPipeline!.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: uniformBuf } },
          { binding: 1, resource: (heightTex ?? this.dummyHeightTex!).createView() },
        ],
      });
      this.bodies.push({
        def, kind, grid, wave, waveT: 0, uniformBuf, bindGroup,
        viewUbuf: [null, null], viewBg: [null, null],
        indexCount: grid.indices.length, vertexBuf, indexBuf, heightTex, charge: 0,
      });
    }
  }

  // ── Events (from sim via game-module) ────────────────────────────────────────

  onSplash(d: LiquidSplashData): void {
    const body = this.bodies.find((b) => b.def.id === d.bodyId);
    if (body?.wave) {
      const rect = body.grid.rect;
      const u = (d.x - rect[0]) / (rect[2] - rect[0]);
      const v = (d.z - rect[1]) / (rect[3] - rect[1]);
      body.wave.disturb(u, v, Math.min(0.35, 0.02 + d.speed * 0.03), 0.03 + d.speed * 0.006);
    }
    const kind = body?.kind ?? liquidKind(d.kind);
    const n = Math.min(40, Math.round(4 + d.speed * 5 * kind.splashiness));
    const steam = d.steam === 1;
    for (let i = 0; i < n; i++) {
      const a = Math.random() * Math.PI * 2;
      const sp = (0.5 + Math.random() * 1.5) * Math.min(4, 0.5 + d.speed * 0.5);
      this.spawn({
        x: d.x, y: d.y + 0.02, z: d.z,
        vx: Math.cos(a) * sp * (steam ? 0.3 : 1),
        vy: steam ? 0.8 + Math.random() : (1.5 + Math.random() * 2.5) * Math.min(3, 0.4 + d.speed * 0.35),
        vz: Math.sin(a) * sp * (steam ? 0.3 : 1),
        age: 0, life: steam ? 1.2 + Math.random() * 0.8 : 0.5 + Math.random() * 0.4,
        s0: steam ? 0.15 : 0.05 + Math.random() * 0.06,
        s1: steam ? 0.9 : 0.02,
        r: steam ? 0.75 : kind.color[0] * 1.4 + 0.15,
        g: steam ? 0.75 : kind.color[1] * 1.4 + 0.15,
        b: steam ? 0.78 : kind.color[2] * 1.4 + 0.25,
        a: steam ? 0.35 : 0.85,
        grav: steam ? -0.6 : 9.8, drag: steam ? 0.98 : 0.995,
        flat: false, ring: false, rot: Math.random() * 6.28, spin: 0,
        additive: false,
      });
    }
    // Ripple ring on the surface.
    if (!steam) {
      this.spawn({
        x: d.x, y: d.y + 0.03, z: d.z, vx: 0, vy: 0, vz: 0,
        age: 0, life: 0.9 + Math.min(1, d.speed * 0.15),
        s0: 0.3, s1: 1.5 + Math.min(3, d.speed * 0.5),
        r: kind.color[0] + 0.3, g: kind.color[1] + 0.3, b: kind.color[2] + 0.35, a: 0.5,
        grav: 0, drag: 1, flat: true, ring: true, rot: 0, spin: 0, additive: false,
      });
    }
  }

  onExplosion(d: ExplosionData): void {
    // Core flash.
    this.spawn({
      x: d.x, y: d.y, z: d.z, vx: 0, vy: 0, vz: 0,
      age: 0, life: 0.22, s0: d.radius * 0.9, s1: d.radius * 2.6,
      r: 1.0, g: 0.92, b: 0.75, a: 1.0,
      grav: 0, drag: 1, flat: false, ring: false, rot: 0, spin: 0, additive: true,
    });
    // Shockwave ring (flat, expanding).
    this.spawn({
      x: d.x, y: Math.max(d.y, 0.05), z: d.z, vx: 0, vy: 0, vz: 0,
      age: 0, life: 0.5, s0: d.radius * 0.5, s1: d.radius * 4.2,
      r: 1.0, g: 0.8, b: 0.5, a: 0.8,
      grav: 0, drag: 1, flat: true, ring: true, rot: 0, spin: 0, additive: true,
    });
    // Fire + embers + smoke.
    const nFire = Math.min(28, 10 + Math.round(d.power));
    for (let i = 0; i < nFire; i++) {
      const a = Math.random() * Math.PI * 2, up = Math.random();
      const sp = (1 - up * 0.6) * (2 + Math.random() * d.power * 0.35);
      this.spawn({
        x: d.x, y: d.y + 0.1, z: d.z,
        vx: Math.cos(a) * sp, vy: 1.5 + up * d.power * 0.4, vz: Math.sin(a) * sp,
        age: 0, life: 0.4 + Math.random() * 0.5,
        s0: 0.3 + Math.random() * 0.4, s1: 0.05,
        r: 1.0, g: 0.35 + Math.random() * 0.4, b: 0.08, a: 0.95,
        grav: 4, drag: 0.96, flat: false, ring: false,
        rot: Math.random() * 6.28, spin: (Math.random() - 0.5) * 8, additive: true,
      });
    }
    for (let i = 0; i < 14; i++) {
      const a = Math.random() * Math.PI * 2;
      this.spawn({
        x: d.x, y: d.y + 0.2, z: d.z,
        vx: Math.cos(a) * (0.5 + Math.random()), vy: 1 + Math.random() * 2.2, vz: Math.sin(a) * (0.5 + Math.random()),
        age: 0, life: 1.6 + Math.random() * 1.4,
        s0: 0.4 + Math.random() * 0.4, s1: 2.2 + Math.random() * 1.5,
        r: 0.22, g: 0.2, b: 0.19, a: 0.4,
        grav: -0.5, drag: 0.985, flat: false, ring: false,
        rot: Math.random() * 6.28, spin: (Math.random() - 0.5) * 2, additive: false,
      });
    }
    // Splashes inside liquid bodies are emitted by the sim as liquid_splash.
  }

  onElectrified(d: LiquidElectrifiedData): void {
    const body = this.bodies.find((b) => b.def.id === d.bodyId);
    if (body) body.charge = Math.min(1.5, d.charge);
  }

  setKind(bodyId: string, kindId: string): void {
    const body = this.bodies.find((b) => b.def.id === bodyId);
    if (!body || !LIQUID_KINDS[kindId as LiquidKindId]) return;
    body.kind = LIQUID_KINDS[kindId as LiquidKindId];
    if (body.wave) body.wave.damping = body.kind.rippleDamping;
  }

  // ── Per-frame update ─────────────────────────────────────────────────────────

  private spawn(p: P): void {
    if (this.particles.length >= PART_MAX) this.particles.shift();
    this.particles.push(p);
  }

  /** Spawn fire particles for burning props (SAB-driven). */
  private spawnFire(reader: EntityReader, interp: Float32Array | null, dt: number): void {
    const count = reader.getEntityCount();
    for (let i = 0; i < count; i++) {
      const sv = reader.getEntitySlotDirect(i);
      if ((sv.u32[ENT.CHUNK_X] & PropFlags.Burning) === 0) continue;
      const intensity = sv.f32[ENT_DATA.BURN + ENT.DATA];
      if (intensity <= 0.02) continue;
      const off = i * 8;
      const px = interp ? interp[off] : sv.f32[ENT.POS_X];
      const py = interp ? interp[off + 1] : sv.f32[ENT.POS_Y];
      const pz = interp ? interp[off + 2] : sv.f32[ENT.POS_Z];
      const sc = (interp ? interp[off + 7] : sv.f32[ENT.SCALE]) || 1;
      // Flame particles — spawn rate ∝ intensity (probabilistic per frame).
      if (Math.random() < intensity * 60 * dt * 0.5) {
        const ox = (Math.random() - 0.5) * sc * 0.7;
        const oz = (Math.random() - 0.5) * sc * 0.7;
        this.spawn({
          x: px + ox, y: py + sc * 0.2, z: pz + oz,
          vx: ox * 0.4, vy: 1.0 + Math.random() * 1.4 * intensity, vz: oz * 0.4,
          age: 0, life: 0.35 + Math.random() * 0.45,
          s0: (0.12 + Math.random() * 0.18) * sc * (0.4 + intensity * 0.6),
          s1: 0.02,
          r: 1.0, g: 0.3 + Math.random() * 0.45, b: 0.05, a: 0.9,
          grav: -2.5, drag: 0.97, flat: false, ring: false,
          rot: Math.random() * 6.28, spin: (Math.random() - 0.5) * 6, additive: true,
        });
      }
      // Smoke — lower rate.
      if (Math.random() < intensity * 22 * dt) {
        this.spawn({
          x: px, y: py + sc * 0.5, z: pz,
          vx: (Math.random() - 0.5) * 0.4, vy: 0.8 + Math.random() * 0.8, vz: (Math.random() - 0.5) * 0.4,
          age: 0, life: 1.4 + Math.random(),
          s0: 0.2 * sc, s1: (0.8 + Math.random() * 0.6) * sc,
          r: 0.16, g: 0.15, b: 0.15, a: 0.32,
          grav: -0.8, drag: 0.99, flat: false, ring: false,
          rot: Math.random() * 6.28, spin: (Math.random() - 0.5) * 1.5, additive: false,
        });
      }
    }
  }

  /** Electric spark showers while a conductive body holds charge. */
  private spawnSparks(dt: number): void {
    for (let bi = 0; bi < this.bodies.length; bi++) {
      const b = this.bodies[bi];
      if (b.charge <= 0.02) continue;
      const sh = b.def.shape;
      const n = Math.ceil(b.charge * 10 * dt * 30);
      for (let i = 0; i < n; i++) {
        let x = 0, z = 0;
        if (sh.shape === "basin") {
          x = sh.x0 + Math.random() * (sh.x1 - sh.x0);
          z = sh.z0 + Math.random() * (sh.z1 - sh.z0);
        } else {
          const a = Math.random() * Math.PI * 2, r = Math.random() * sh.radius;
          x = sh.cx + Math.cos(a) * r; z = sh.cz + Math.sin(a) * r;
        }
        this.spawn({
          x, y: sh.surfaceY + 0.05, z,
          vx: 0, vy: 0.3 + Math.random() * 0.7, vz: 0,
          age: 0, life: 0.15 + Math.random() * 0.2,
          s0: 0.05 + Math.random() * 0.08, s1: 0.01,
          r: 0.55, g: 0.85, b: 1.0, a: 0.95,
          grav: 0, drag: 1, flat: false, ring: false,
          rot: 0, spin: 0, additive: true,
        });
      }
    }
  }

  /** Burning-prop glow lights (called by the renderer's collectPointLights). */
  collectFireLights(reader: EntityReader, interp: Float32Array | null, out: FireLight[]): void {
    const count = reader.getEntityCount();
    for (let i = 0; i < count && out.length < 4; i++) {
      const sv = reader.getEntitySlotDirect(i);
      if ((sv.u32[ENT.CHUNK_X] & PropFlags.Burning) === 0) continue;
      const intensity = sv.f32[ENT_DATA.BURN + ENT.DATA];
      if (intensity <= 0.05) continue;
      const off = i * 8;
      const flicker = 0.8 + 0.2 * Math.sin(this.time * 37 + i * 1.7);
      out.push({
        position: [interp ? interp[off] : sv.f32[ENT.POS_X], (interp ? interp[off + 1] : sv.f32[ENT.POS_Y]) + 0.5, interp ? interp[off + 2] : sv.f32[ENT.POS_Z]],
        color: [1.0, 0.55, 0.15],
        intensity: (1.5 + intensity * 2.5) * flicker,
        radius: 6,
      });
    }
  }

  update(dt: number, reader: EntityReader | null, interp: Float32Array | null): void {
    this.time += dt;
    if (reader) this.spawnFire(reader, interp, dt);
    this.spawnSparks(dt);

    // Decay electrification shimmer.
    for (let i = 0; i < this.bodies.length; i++) {
      const b = this.bodies[i];
      if (b.charge > 0) b.charge = Math.max(0, b.charge - dt * 1.8);
    }

    // Advance wave grids (~30 Hz).
    for (let i = 0; i < this.bodies.length; i++) {
      const b = this.bodies[i];
      if (!b.wave || !b.heightTex) continue;
      b.waveT += dt;
      if (b.waveT >= 1 / 30) {
        b.wave.step();
        b.waveT %= 1 / 30;
        this.device.queue.writeTexture(
          { texture: b.heightTex },
          b.wave.h0 as Float32Array<ArrayBuffer>,
          { bytesPerRow: b.wave.texW * 4 },
          { width: b.wave.texW, height: b.wave.texH },
        );
      }
    }

    // Integrate particles.
    const P = this.particles;
    for (let i = P.length - 1; i >= 0; i--) {
      const p = P[i];
      p.age += dt;
      if (p.age >= p.life) { P.splice(i, 1); continue; }
      p.vy -= p.grav * dt;
      const dr = Math.pow(p.drag, dt * 60);
      p.vx *= dr; p.vy *= dr; p.vz *= dr;
      p.x += p.vx * dt; p.y += p.vy * dt; p.z += p.vz * dt;
      p.rot += p.spin * dt;
    }
  }

  // ── Draw ────────────────────────────────────────────────────────────────────

  /** Per-view (portal view) scenery uniform buffer + bind group, lazily
   *  created. view is 1|2 (portal index + 1); view 0 uses the shared fields. */
  private viewScenery(view: number): { ubuf: GPUBuffer; bg: GPUBindGroup } | null {
    const i = view - 1;
    let r = this.viewSceneryRes[i];
    if (!r && this.sceneryPipeline) {
      const ubuf = this.device.createBuffer({
        label: `scenery-u-v${i}`, size: 96,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
      });
      const bg = this.device.createBindGroup({
        label: `scenery-bg-v${i}`,
        layout: this.sceneryPipeline.getBindGroupLayout(0),
        entries: [{ binding: 0, resource: { buffer: ubuf } }],
      });
      r = this.viewSceneryRes[i] = { ubuf, bg };
    }
    return r;
  }

  /** Per-view particle uniform buffer + bind group (shared storage buffer). */
  private viewPart(view: number): { ubuf: GPUBuffer; bg: GPUBindGroup } | null {
    const i = view - 1;
    let r = this.viewPartRes[i];
    if (!r && this.partPipelineAlpha && this.partSBuf) {
      const ubuf = this.device.createBuffer({
        label: `part-u-v${i}`, size: 96,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
      });
      const bg = this.device.createBindGroup({
        label: `part-bg-v${i}`,
        layout: this.partPipelineAlpha.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: ubuf } },
          { binding: 1, resource: { buffer: this.partSBuf } },
        ],
      });
      r = this.viewPartRes[i] = { ubuf, bg };
    }
    return r;
  }

  /** Opaque scenery (basin walls/floor, round-pool shell). Call after ground. */
  renderScenery(pass: GPURenderPassEncoder, viewProj: Float32Array, cameraPos: [number, number, number], view = 0): void {
    if (!this.sceneryPipeline || !this.sceneryUbuf) return;
    const u = new Float32Array(24);
    u.set(viewProj, 0);
    u[16] = cameraPos[0]; u[17] = cameraPos[1]; u[18] = cameraPos[2];
    u[19] = this.time;
    let ubuf = this.sceneryUbuf;
    let bg = this.sceneryBg;
    if (view > 0) {
      const r = this.viewScenery(view);
      if (!r) return;
      ubuf = r.ubuf; bg = r.bg;
    }
    this.device.queue.writeBuffer(ubuf, 0, u);
    pass.setPipeline(this.sceneryPipeline);
    pass.setBindGroup(0, bg);
    pass.setBindGroup(1, this.sceneryLightBg);
    if (this.sceneryShadowBg) pass.setBindGroup(2, this.sceneryShadowBg);
    for (let i = 0; i < this.sceneryMeshes.length; i++) {
      const m = this.sceneryMeshes[i];
      pass.setVertexBuffer(0, m.vb);
      pass.setIndexBuffer(m.ib, "uint32");
      pass.drawIndexed(m.count);
    }
  }

  /** Transparent liquid surfaces + all particles. Call after opaque props. */
  renderLiquids(pass: GPURenderPassEncoder, viewProj: Float32Array, cameraPos: [number, number, number], camRight: [number, number, number], camUp: [number, number, number], view = 0): void {
    // ── Liquid surfaces ──
    if (this.liquidPipeline) {
      pass.setPipeline(this.liquidPipeline);
      const u = new Float32Array(52);
      u.set(viewProj, 0);
      u[16] = cameraPos[0]; u[17] = cameraPos[1]; u[18] = cameraPos[2];
      u[19] = this.time;
      for (let bi = 0; bi < this.bodies.length; bi++) {
        const b = this.bodies[bi];
        const k = b.kind;
        const sh = b.def.shape;
        const rect = sh.shape === "basin"
          ? [sh.x0, sh.z0, sh.x1, sh.z1]
          : [sh.cx - sh.radius, sh.cz - sh.radius, sh.cx + sh.radius, sh.cz + sh.radius];
        u[20] = rect[0]; u[21] = rect[1]; u[22] = rect[2]; u[23] = rect[3];
        u[24] = sh.surfaceY; u[25] = k.waveAmp; u[26] = k.waveSpeed; u[27] = b.def.mode === "sim" ? 1 : 0;
        u[28] = k.color[0]; u[29] = k.color[1]; u[30] = k.color[2]; u[31] = k.opacity;
        u[32] = k.deepColor[0]; u[33] = k.deepColor[1]; u[34] = k.deepColor[2]; u[35] = k.bump;
        u[36] = k.emissive[0]; u[37] = k.emissive[1]; u[38] = k.emissive[2]; u[39] = b.charge;
        u[40] = b.grid.nx; u[41] = b.grid.nz; u[42] = LIQUID_PATTERN_ID[k.pattern]; u[43] = k.foam;
        u[48] = k.gloss;
        // Per-view buffer: portal view passes share the frame's single
        // submit — a shared buffer would only hold the last view's data.
        let ubuf = b.uniformBuf;
        let bg = b.bindGroup;
        if (view > 0) {
          const vi = view - 1;
          if (!b.viewUbuf[vi]) {
            b.viewUbuf[vi] = this.device.createBuffer({
              label: `liquid-${b.def.id}-u-v${vi}`, size: 208,
              usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
            });
            b.viewBg[vi] = this.device.createBindGroup({
              label: `liquid-${b.def.id}-bg-v${vi}`,
              layout: this.liquidPipeline.getBindGroupLayout(0),
              entries: [
                { binding: 0, resource: { buffer: b.viewUbuf[vi]! } },
                { binding: 1, resource: (b.heightTex ?? this.dummyHeightTex!).createView() },
              ],
            });
          }
          ubuf = b.viewUbuf[vi]!; bg = b.viewBg[vi]!;
        }
        this.device.queue.writeBuffer(ubuf, 0, u);
        pass.setBindGroup(0, bg);
        pass.setBindGroup(1, this.liquidLightBg);
        pass.setVertexBuffer(0, b.vertexBuf);
        pass.setIndexBuffer(b.indexBuf, b.grid.indices instanceof Uint32Array ? "uint32" : "uint16");
        pass.drawIndexed(b.indexCount);
      }
    }

    // ── Particles ──
    if (this.particles.length === 0 || !this.partUbuf || !this.partBg) return;
    const u = new Float32Array(24);
    u.set(viewProj, 0);
    u[16] = camRight[0]; u[17] = camRight[1]; u[18] = camRight[2];
    u[20] = camUp[0]; u[21] = camUp[1]; u[22] = camUp[2];
    let partUbuf = this.partUbuf;
    let partBg = this.partBg;
    if (view > 0) {
      const r = this.viewPart(view);
      if (!r) return;
      partUbuf = r.ubuf; partBg = r.bg;
    }
    this.device.queue.writeBuffer(partUbuf, 0, u);

    // Pack instances — alpha-blended first, then additive. Both draw from the
    // same storage buffer with different firstInstance offsets.
    const data = this._partData;
    let nAlpha = 0;
    for (let pi = 0; pi < this.particles.length; pi++) {
      const p = this.particles[pi];
      if (p.additive) continue;
      const t = p.age / p.life;
      const o = nAlpha * PART_STRIDE;
      data[o] = p.x; data[o + 1] = p.y; data[o + 2] = p.z;
      data[o + 3] = p.s0 + (p.s1 - p.s0) * t;
      data[o + 4] = p.r; data[o + 5] = p.g; data[o + 6] = p.b;
      data[o + 7] = p.a * (1 - t);
      data[o + 8] = p.flat ? 1 : 0; data[o + 9] = p.ring ? 1 : 0;
      data[o + 10] = p.rot; data[o + 11] = 0;
      nAlpha++;
    }
    let nAdd = 0;
    for (let pi = 0; pi < this.particles.length; pi++) {
      const p = this.particles[pi];
      if (!p.additive) continue;
      const t = p.age / p.life;
      const o = (nAlpha + nAdd) * PART_STRIDE;
      data[o] = p.x; data[o + 1] = p.y; data[o + 2] = p.z;
      data[o + 3] = p.s0 + (p.s1 - p.s0) * t;
      data[o + 4] = p.r; data[o + 5] = p.g; data[o + 6] = p.b;
      data[o + 7] = p.a * (1 - t);
      data[o + 8] = p.flat ? 1 : 0; data[o + 9] = p.ring ? 1 : 0;
      data[o + 10] = p.rot; data[o + 11] = 0;
      nAdd++;
    }
    this.device.queue.writeBuffer(this.partSBuf!, 0, data, 0, (nAlpha + nAdd) * PART_STRIDE);
    if (nAlpha > 0 && this.partPipelineAlpha) {
      pass.setPipeline(this.partPipelineAlpha);
      pass.setBindGroup(0, partBg);
      pass.draw(6, nAlpha, 0, 0);
    }
    if (nAdd > 0 && this.partPipelineAdd) {
      pass.setPipeline(this.partPipelineAdd);
      pass.setBindGroup(0, partBg);
      pass.draw(6, nAdd, 0, nAlpha);
    }
  }

  /** Scenery casts shadows (round-pool wall, coping lip). */
  renderDepth(pass: GPURenderPassEncoder, lightVP: Float32Array): void {
    if (!this.sceneryDepthPipeline || !this.sceneryDepthUbuf) return;
    this.device.queue.writeBuffer(this.sceneryDepthUbuf, 0, lightVP as BufferSource);
    pass.setPipeline(this.sceneryDepthPipeline);
    pass.setBindGroup(0, this.sceneryDepthBg);
    for (let i = 0; i < this.sceneryMeshes.length; i++) {
      const m = this.sceneryMeshes[i];
      pass.setVertexBuffer(0, m.vb);
      pass.setIndexBuffer(m.ib, "uint32");
      pass.drawIndexed(m.count);
    }
  }

  /** Player head below a liquid surface → tint for an underwater overlay. */
  cameraSubmersion(camPos: [number, number, number]): { kind: LiquidKindDef; depth: number } | null {
    for (let i = 0; i < this.bodies.length; i++) {
      const b = this.bodies[i];
      const sh = b.def.shape;
      const inFp = sh.shape === "basin"
        ? camPos[0] >= sh.x0 && camPos[0] <= sh.x1 && camPos[2] >= sh.z0 && camPos[2] <= sh.z1
        : (camPos[0] - sh.cx) ** 2 + (camPos[2] - sh.cz) ** 2 <= sh.radius * sh.radius;
      if (!inFp) continue;
      const depth = sh.surfaceY - camPos[1];
      if (depth > 0) return { kind: b.kind, depth };
    }
    return null;
  }
}
