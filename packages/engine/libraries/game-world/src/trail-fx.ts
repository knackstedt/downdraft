// ============================================================================
// TrailFX — renderer side of the powder/liquid trail system.
//
// The sim owns the authoritative cell store; this module mirrors it as a set
// of instanced surface quads (one per cell) drawn in the transparent pass,
// plus a small CPU particle pool for ignition flashes, trail flames, smoke,
// gunpowder sparks, and amberstone glimmers.
//
// Cells arrive via `applyDelta` (sim → renderer events) and are packed into a
// storage buffer only when the set changes — static trails cost zero per-frame
// CPU beyond one instanced draw. Cells anchored to moving props simply arrive
// as more upserts (the sim re-resolves their world position each tick).
// ============================================================================

import {
  powderKind,
  trailCol,
  trailColCenter,
  trailColKey,
  TRAIL_CELL,
  TRAIL_MAX_CELLS,
  TrailCellState,
  type PowderKind,
  type TrailDeltaData,
} from "./trails";

// ── Instance layout (must match the WGSL Cell struct) ───────────────────────
//  pos:    vec4f  xyz + half-size
//  normal: vec4f  xyz + seed
//  color:  vec4f  rgb + alpha
//  misc:   vec4f  x=kind y=state|ring2Mask<<2 z=fill/power w=ghost*16+mask
const CELL_STRIDE = 16;
const CELL_BUF_MAX = TRAIL_MAX_CELLS + 320; // + ghost preview slots
const KIND_CODE: Record<PowderKind, number> = { gasoline: 0, gunpowder: 1, amberstone: 2 };
const GHOST_BASE = TRAIL_MAX_CELLS;         // first ghost slot in the buffer
const GHOST_MAX = 300;
// Quad size: the field contour can run ~1.2 cells past an outer column, so
// each quad needs ~1.4 cells of reach or the contour clips at the raster
// edge.
const BLOB_QUAD = TRAIL_CELL * 2.8;
// ── Shared density field ───────────────────────────────────────────────────
// Gasoline + gunpowder coverage is NOT a per-cell shape: occupied columns
// are splatted as gaussians into a texture (x = gas, y = powder) and every
// fragment bilinearly samples the same field. The silhouette is a smooth
// isocontour — marching-squares behavior — and merged deposits share one
// flat interior with zero cell seams. Rebuilt with the cell buffer whenever
// the set changes.
const FIELD_TEX = 1024;                      // fixed texture size
const FIELD_NORM = 2.5;                      // field units per 1.0 sample
// Splat sigma per channel (cells). Wide enough that DIAGONALLY adjacent
// columns (1.41 cells apart) merge above the coverage threshold — the
// contour then flows as one smooth metaball instead of a dot chain.
const FIELD_SIGMA = [0.9, 0.78];             // [gasoline, gunpowder]
const FIELD_REACH = 2.2;                     // splat cutoff (cells)
const FIELD_PAD = 3;                         // bounds padding (cells)
const FIELD_MIN_TEXEL = TRAIL_CELL / 5;      // ≤3cm texels
// Verts per instance: 6 for the surface decal + MOUND_SEGS*9 for the powder
// mound dome — apex→shoulder fan + shoulder→skirt strip per segment
// (collapsed to a point for non-gunpowder cells).
const MOUND_SEGS = 12;
const CELL_VERTS = 6 + MOUND_SEGS * 9;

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

const TRAIL_SHADER = /* wgsl */ `
struct Uniforms {
  viewProj: mat4x4f,
  cameraPos: vec3f,
  time: f32,
  // Density-field rect: xy = world origin of the grid, zw = 1/extent so
  // world→uv = (worldPos.xz - xy) * zw.
  fieldRect: vec4f,
};
@group(0) @binding(0) var<uniform> u: Uniforms;
struct Cell {
  pos: vec4f,
  normal: vec4f,
  color: vec4f,
  misc: vec4f,
};
@group(0) @binding(1) var<storage, read> cells: array<Cell>;
// x = gasoline density, y = gunpowder density (gaussian-splatted occupancy).
@group(0) @binding(2) var fieldTex: texture_2d<f32>;
@group(0) @binding(3) var fieldSamp: sampler;
${LIGHTING_WGSL}
@group(1) @binding(0) var<uniform> lighting: FrameLighting;

struct VOut {
  @builtin(position) clip: vec4f,
  @location(0) uv: vec2f,
  @location(1) color: vec4f,
  @location(2) @interpolate(flat) misc: vec4f,
  @location(3) worldPos: vec3f,
  @location(4) seed: f32,
  // xyz = world-space shading normal, w = mound flag (1 = cone vert).
  @location(5) wnrm: vec4f,
};

fn hash21(p: vec2f) -> f32 {
  return fract(sin(dot(p, vec2f(127.1, 311.7))) * 43758.5453123);
}

// Value noise + 2-octave fbm sampled in WORLD space (worldPos.xz) — the same
// field from every cell's quad, so eroded edges and interior mottling are
// continuous across cells instead of per-quad circles.
fn vnoise(p: vec2f) -> f32 {
  let i = floor(p);
  let f = fract(p);
  let u = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash21(i), hash21(i + vec2f(1.0, 0.0)), u.x),
             mix(hash21(i + vec2f(0.0, 1.0)), hash21(i + vec2f(1.0, 1.0)), u.x), u.y);
}
fn fbm2(p: vec2f) -> f32 {
  return vnoise(p) * 0.65 + vnoise(p * 2.7 + vec2f(13.7, 9.1)) * 0.35;
}

// Bicubic B-spline reconstruction of the density field — four bilinear
// taps at computed offsets reproduce the C1 cubic kernel, so the
// isocontour is smooth curves instead of the piecewise-linear (blocky)
// contour you get thresholding hardware bilinear at texel scale.
fn fieldDens(worldXZ: vec2f) -> vec2f {
  let uv = (worldXZ - u.fieldRect.xy) * u.fieldRect.zw;
  // Texel space with texel centers at integers.
  let p = uv * ${FIELD_TEX}.0 - 0.5;
  let i = floor(p);
  let f = p - i;
  let f2 = f * f;
  let f3 = f2 * f;
  // Cubic B-spline weights for taps at -1, 0, +1, +2.
  let w0 = ((1.0 - f) * (1.0 - f) * (1.0 - f)) / 6.0;
  let w1 = (3.0 * f3 - 6.0 * f2 + 4.0) / 6.0;
  let w2 = (-3.0 * f3 + 3.0 * f2 + 3.0 * f + 1.0) / 6.0;
  let w3 = f3 / 6.0;
  // Pair taps (-1,0) and (+1,+2) into single bilinear reads — each sample
  // lands between the pair's texels weighted by the kernel split.
  let g0 = w0 + w1;
  let g1 = w2 + w3;
  let h0 = w1 / g0;
  let h1 = w3 / g1;
  let inv = 1.0 / ${FIELD_TEX}.0;
  let sx0 = (i.x + h0.x - 0.5) * inv;
  let sx1 = (i.x + h1.x + 1.5) * inv;
  let sy0 = (i.y + h0.y - 0.5) * inv;
  let sy1 = (i.y + h1.y + 1.5) * inv;
  let s00 = textureSampleLevel(fieldTex, fieldSamp, vec2f(sx0, sy0), 0.0).xy;
  let s10 = textureSampleLevel(fieldTex, fieldSamp, vec2f(sx1, sy0), 0.0).xy;
  let s01 = textureSampleLevel(fieldTex, fieldSamp, vec2f(sx0, sy1), 0.0).xy;
  let s11 = textureSampleLevel(fieldTex, fieldSamp, vec2f(sx1, sy1), 0.0).xy;
  return (s00 * g0.x + s10 * g1.x) * g0.y + (s01 * g0.x + s11 * g1.x) * g1.y;
}

@vertex
fn vs(@builtin(vertex_index) vi: u32, @builtin(instance_index) ii: u32) -> VOut {
  let c = cells[ii];
  let n = c.normal.xyz;
  let kind = i32(c.misc.x + 0.5);
  let fill = c.misc.z;
  // misc.w bits: 0-7 same-kind neighbor mask, 8 ghost, 9 heap-peak flag,
  // 10-13 same-kind neighbor count (caps mound bonus), 14+ local heap
  // total in quarter-units (mound height/radius drive).
  let pk = i32(c.misc.w + 0.5);
  let peak = f32((pk >> 9) & 1);
  let ncnt = f32((pk >> 10) & 15);
  let heap = f32((pk >> 14) & 0x3FFFF) * 0.25;
  // Tangent frame on the deposit surface. Quads stay axis-aligned to the
  // XZ column grid — the neighbor mask (which edge merges into which cell)
  // only lines up when every quad shares the grid orientation. Variation
  // comes from world-space noise in the fragment stage instead.
  var t: vec3f; var b: vec3f;
  if (abs(n.y) > 0.95) {
    t = vec3f(1.0, 0.0, 0.0); b = vec3f(0.0, 0.0, 1.0);
  } else {
    t = normalize(cross(vec3f(0.0, 1.0, 0.0), n));
    b = cross(n, t);
  }
  var world = c.pos.xyz;
  var uv = vec2f(0.5, 0.5);
  var wn = n;
  var mound = 0.0;
  if (vi < 6u) {
    var corner = array<vec2f, 6>(
      vec2f(-0.5, -0.5), vec2f(0.5, -0.5), vec2f(0.5, 0.5),
      vec2f(-0.5, -0.5), vec2f(0.5, 0.5), vec2f(-0.5, 0.5),
    )[vi];
    world = c.pos.xyz + (t * corner.x + b * corner.y) * c.pos.w;
    uv = corner + 0.5;
  } else {
    // Powder mound — a MOUND_SEGS-segment dome (apex + shoulder ring +
    // skirt ring per segment) rising off the deposit plane, so the profile
    // rounds like heaped granules instead of a hard cone. It only appears
    // once the cell holds a real pile (fill eases in past ~2.5 units); thin
    // fuse lines stay flat decals. Non-gunpowder cells collapse it to a
    // degenerate point (zero-area tris).
    var coneH = 0.0;
    var coneR = 0.0;
    if (kind == 1) {
      // Only the local-max cell raises a mound — one dome per heap, scaled
      // by the LOCAL heap total: per-cell fill saturates at cellCap, so
      // without the heap term a deep pour would stop growing (the "hard
      // limit"). Squat + wide (angle of repose ~35°); a tall narrow cone
      // reads as a rock pyramid.
      let m = smoothstep(0.16, 0.38, fill) * peak;
      coneH = m * min(0.32, mix(0.03, 0.10, fill) + heap * 0.005 + ncnt * 0.006);
      // No peak → zero-area ring: a flat cone skirt rasterizes an octagon
      // patch per cell (the "matrix" artifact). Fixed cell basis — pos.w
      // is the blob quad size now, not the column scale. Radius grows a
      // touch faster than height — heaps slump outward (angle of repose).
      coneR = m * min(0.3, ${TRAIL_CELL} * (0.9 + heap * 0.016));
    }
    let j = (vi - 6u) % 9u;
    let seg = (vi - 6u) / 9u;
    if (j == 0u) {
      // Apex — leaned off-center per cell so overlapping domes don't read
      // as a grid of symmetric bumps.
      let lean = (hash21(c.pos.xz * 3.7) - 0.5) * coneR * 0.4;
      let leanZ = (hash21(c.pos.zx * 5.1) - 0.5) * coneR * 0.4;
      world = c.pos.xyz + n * coneH + (t * lean + b * leanZ);
      wn = n;
    } else {
      // Ring vert — shoulder ring (j 1-3,6-7) bends the profile round, the
      // skirt ring (j 4-5,8) plants the base. Per-corner radial jitter
      // gives the heap an irregular footprint.
      let isMid = j == 1u || j == 2u || j == 3u || j == 6u || j == 7u;
      let off = select(0u, 1u, j == 2u || j == 5u || j == 7u || j == 8u);
      let a = f32(seg + off) * ${(Math.PI * 2) / MOUND_SEGS};
      let dir = t * cos(a) + b * sin(a);
      let rj = 0.85 + 0.30 * hash21(vec2f(f32(seg + off), 0.0) + c.pos.xz * 7.7);
      let rr = select(coneR * rj, coneR * 0.66 * (0.9 + 0.1 * rj), isMid);
      let hh = select(0.0, coneH * 0.62, isMid);
      world = c.pos.xyz + dir * rr + n * hh;
      uv = vec2f(0.5) + vec2f(cos(a), sin(a)) * (rr / max(c.pos.w, 1e-4));
      // Dome normal — up-biased at the shoulder, outward at the skirt, so
      // the lit surface curves instead of facet-stepping.
      let wnSide = select(normalize(n * 0.35 + dir * 0.9),
                          normalize(n * 0.72 + dir * 0.68), isMid);
      wn = select(n, wnSide, coneR > 1e-6);
    }
    mound = 1.0;
  }
  var out: VOut;
  out.clip = u.viewProj * vec4f(world, 1.0);
  out.uv = uv;
  out.color = c.color;
  out.misc = c.misc;
  out.worldPos = world;
  out.seed = c.normal.w;
  out.wnrm = vec4f(wn, mound);
  return out;
}

@fragment
fn fs(in: VOut) -> @location(0) vec4f {
  let local = in.uv - 0.5;
  let kind = i32(in.misc.x + 0.5);
  let state = i32(in.misc.y + 0.5) & 3;
  let fill = in.misc.z;
  let packed = i32(in.misc.w + 0.5);
  let ghost = (packed >> 8) & 1;
  let nmask = packed & 255;
  let d = length(local) * 2.0;
  var rgb = in.color.rgb;
  var a = in.color.a;
  // Shared density field — identical for every quad covering this pixel,
  // so coverage is one continuous isocontour across the whole deposit.
  let dens = fieldDens(in.worldPos.xz) * ${FIELD_NORM};
  var cov = 0.0;

  if (in.wnrm.w > 0.5) {
    // ── Powder heap: lit 3D mound — hemisphere ambient + sun diffuse with
    // noise-perturbed normals (breaks the faceted silhouette) + fine
    // mottling so it reads as stacked granules, not a decal. ──
    let wnp = in.worldPos.xz * 47.0;
    let wn = normalize(in.wnrm.xyz + vec3f(fbm2(wnp) - 0.5, 0.0, fbm2(wnp + vec2f(31.0, 17.0)) - 0.5) * 0.45);
    let sunDir = normalize(lighting.sunDir);
    let dif = max(dot(wn, sunDir), 0.0) * lighting.sunColor;
    let hemi = mix(lighting.groundAmbient, lighting.skyAmbient, wn.y * 0.5 + 0.5);
    // Granular mottling — smooth fbm (a lattice hash reads as newsprint);
    // the xz projection is y-offset so grain tracks up the dome sides.
    let gp = in.worldPos.xz * 55.0 + vec2f(in.worldPos.y * 43.0, -in.worldPos.y * 29.0);
    let mottle = fbm2(gp);
    let pin = fbm2(gp * 2.6 + vec2f(5.0, 13.0));
    // Fill-light floor — facets facing away from the sun used to fall to
    // ~black and read as missing faces in the pile. The dome sits nearly
    // opaque while the flat mat blends translucent over pale ground, so
    // the lighting is pushed up until both read as the same powder.
    let lit = hemi * lighting.ambientIntensity * 1.6 + dif * 0.7
            + lighting.skyAmbient * 0.9 + vec3f(0.28);
    rgb = in.color.rgb * (0.74 + 0.28 * mottle) * (1.0 - 0.18 * step(0.72, pin)) * lit;
    // Skirt ambient occlusion — grounds the pile against the floor.
    rgb *= mix(1.0, 0.85, clamp(d - 0.3, 0.0, 1.0));
  } else if (kind == 0) {
    // ── Gasoline: wet slick — coverage is the isocontour of the shared
    // density field, so deposits glob into one continuous organic outline
    // (marching-squares contour) with a perfectly flat interior. ──
    // Mottle at a fine scale — ~11cm features resonate with the 15cm cell
    // pitch and read as a checkerboard quilt.
    let field = fbm2(in.worldPos.xz * 23.0);
    // Warp the THRESHOLD, not the lookup — displacing the field position
    // punches organic holes through the interior; a noisy isolevel only
    // wobbles the contour. Broad + shallow: tight high-frequency wobble
    // reads as jagged edges rather than an organic outline.
    let tn = (fbm2(in.worldPos.xz * 5.2) - 0.5) * 0.4;
    cov = smoothstep(0.45 + tn, 0.95 + tn, dens.x);
    a *= cov;
    // Interior pixels go fully opaque — overlapping translucent quads
    // otherwise double-blend and trace a faint grid over the slick. Ramp
    // early so even thin coverage reads as a wet film, not a faint stain.
    a = mix(a, 1.0, smoothstep(0.4, 0.8, cov));
    // Additive shading only where coverage is solid — at the eroding edge
    // these terms read as bright frosting instead of a soft wet rim.
    let shadew = smoothstep(0.7, 0.95, cov);
    // Meniscus: the slick's rim darkens — sells the wet outline.
    let rim = cov * (1.0 - cov) * 4.0;
    rgb *= 1.0 - 0.28 * clamp(rim, 0.0, 1.0) * shadew;
    // Thinned fringe pixels darken — wet translucency, not pale frosting.
    rgb *= 0.55 + 0.45 * smoothstep(0.05, 0.55, cov);
    // Wet mottle + faint iridescent banding. Keep both low-contrast —
    // strong swirls read as wood grain, not fuel.
    rgb *= 0.94 + 0.06 * field;
    let band = sin(field * 22.0);
    rgb += (vec3f(0.10, 0.05, 0.14) * max(band, 0.0)
          + vec3f(0.03, 0.09, 0.09) * max(-band, 0.0)) * 0.08 * shadew;
    // Wet sheen — broad grazing-angle skylight reflection across the film
    // so the slick reads as liquid even under flat lighting, not soot.
    let V = normalize(u.cameraPos - in.worldPos);
    let sheen = pow(1.0 - max(V.y, 0.0), 3.0);
    rgb += lighting.skyAmbient * sheen * 0.22 * shadew;
    // Sun glint off the film — flat up-normal: cell normals vary by a few
    // degrees, and pow(n·h, 80) turns that into per-cell specular patches
    // (the "square stitching" artifact).
    let R = reflect(-normalize(lighting.sunDir), vec3f(0.0, 1.0, 0.0));
    rgb += lighting.sunColor * pow(max(dot(R, V), 0.0), 240.0) * 0.30 * shadew;
  } else if (kind == 1) {
    // ── Gunpowder: dusted powder — soft blob + organic tonal mottling +
    // pinprick holes where the dusting runs thin, so it reads as sifted
    // granules rather than a clean tile. ──
    let field = fbm2(in.worldPos.xz * 13.0);
    let tn = (fbm2(in.worldPos.xz * 6.0) - 0.5) * 0.3;
    // Sharper threshold than gasoline — a dusted mat, not a goo blob.
    cov = smoothstep(0.5 + tn, 1.05 + tn, dens.y);
    // Crumble the contour fringe into grains — gated by (1-cov) so solid
    // interior never dips to floor color.
    let grainEdge = fbm2(in.worldPos.xz * 78.0 + vec2f(23.0, 9.0));
    cov -= (1.0 - cov) * (1.0 - grainEdge) * 0.85;
    // ~2mm blotches for tone, ~1mm pinpricks nibbling the coverage near
    // the edge — smooth noise, not a lattice hash (which reads as
    // halftone/newsprint from above).
    let mottle = fbm2(in.worldPos.xz * 38.0 + vec2f(7.3, 2.1));
    let pin = fbm2(in.worldPos.xz * 105.0 + vec2f(3.7, 9.4));
    a *= cov;
    a = mix(a, 1.0, smoothstep(0.6, 0.95, cov));
    // Pin thins read as tone variation, not translucency — letting them cut
    // alpha leaves floor-colored pinholes along the mat.
    rgb *= 0.86 + 0.14 * smoothstep(0.15, 0.55, pin);
    // Stray dusting past the silhouette — irregular clumps near edges.
    let stray = smoothstep(0.72, 0.80, fbm2(in.worldPos.xz * 30.0 + vec2f(19.0, 5.0)))
              * smoothstep(0.3, 0.0, cov);
    a = max(a, stray * 0.4 * in.color.a);
    rgb *= 0.74 + 0.35 * mottle;
  } else {
    // ── Amberstone: center dot + connection strips (redstone-style) ──
    let dot = 1.0 - smoothstep(0.30, 0.40, d);
    var strip = 0.0;
    if ((nmask & 1) != 0) { strip = max(strip, (1.0 - smoothstep(0.10, 0.15, abs(local.y))) * step(0.0, local.x)); }
    if ((nmask & 2) != 0) { strip = max(strip, (1.0 - smoothstep(0.10, 0.15, abs(local.y))) * step(local.x, 0.0)); }
    if ((nmask & 4) != 0) { strip = max(strip, (1.0 - smoothstep(0.10, 0.15, abs(local.x))) * step(0.0, local.y)); }
    if ((nmask & 8) != 0) { strip = max(strip, (1.0 - smoothstep(0.10, 0.15, abs(local.x))) * step(local.y, 0.0)); }
    // Faint dust specks across the cell.
    let speck = step(hash21(floor(in.uv * 13.0) + in.seed * 53.0), 0.06) * 0.5;
    let shape = max(max(dot, strip), speck);
    a *= shape;
    // Powered dust glows hot orange; unpowered sits dark red.
    let glow = fill * (0.75 + 0.25 * sin(u.time * 9.0 + in.seed * 20.0));
    rgb = mix(rgb, vec3f(1.0, 0.35, 0.08), glow) + vec3f(0.5, 0.1, 0.02) * glow * 0.6;
  }

  if (state == 1) {
    // Burning: char-darkened base + a coherent flame glow. The envelope is
    // driven by the shared coverage field and the flicker by world-space
    // scrolling noise — a merged deposit burns as ONE fire (hot rim where
    // the vapor mixes at the silhouette, licking tongues inside) instead
    // of a per-cell quilt of radial dots at different phases.
    let fl1 = fbm2(in.worldPos.xz * 16.0 + vec2f(u.time * 1.1, -u.time * 3.2));
    let fl2 = fbm2(in.worldPos.xz * 43.0 + vec2f(-u.time * 1.7, -u.time * 4.6));
    var env = cov * (1.0 - cov) * 4.0;
    env = max(env, clamp(fl1 * fl2 * 1.9 - 0.42, 0.0, 1.0) * smoothstep(0.1, 0.55, cov));
    if (in.wnrm.w > 0.5) {
      // Mound cells have no field coverage — give the pile a soft radial
      // burn envelope instead.
      env = max(env, fl2 * smoothstep(1.0, 0.3, d) * 0.7);
    }
    if (kind == 1) {
      // Gunpowder — fast yellow-white fuse burn.
      rgb *= 0.42;
      rgb += vec3f(1.0, 0.50, 0.10) * env * (0.6 + 0.4 * fl2)
           + vec3f(1.0, 0.82, 0.40) * env * env * fl1;
    } else {
      // Gasoline — boiling fuel with an orange burning rim. Keep the base
      // lifted enough that the slick still reads under the flames.
      rgb *= 0.55;
      rgb += vec3f(0.95, 0.30, 0.06) * env * (0.7 + 0.5 * fl2)
           + vec3f(1.0, 0.68, 0.22) * env * env * fl1 * 1.2;
    }
  } else if (state == 2) {
    // Charred.
    rgb *= 0.18;
    a *= 0.7;
  }
  if (ghost == 1) {
    // Line-placement preview: translucent pulse.
    a *= 0.4 * (0.7 + 0.3 * sin(u.time * 6.0));
    rgb = mix(rgb, vec3f(1.0), 0.25);
  }
  if (a < 0.004) { discard; }
  return vec4f(rgb, a);
}
`;

const TRAIL_PART_SHADER = /* wgsl */ `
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
  misc: vec4f, // x: flat(1)/billboard(0), y: ring(1)/disc(0), z: rot, w: flame stretch (>1 = upright tongue)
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
  var corner = array<vec2f, 6>(
    vec2f(-0.5, -0.5), vec2f(0.5, -0.5), vec2f(0.5, 0.5),
    vec2f(-0.5, -0.5), vec2f(0.5, 0.5), vec2f(-0.5, 0.5),
  )[vi];
  let cr = cos(p.misc.z);
  let sr = sin(p.misc.z);
  corner = vec2f(corner.x * cr - corner.y * sr, corner.x * sr + corner.y * cr);
  var world: vec3f;
  if (p.misc.x > 0.5) {
    world = p.pos + vec3f(corner.x * p.size, 0.0, corner.y * p.size);
  } else if (p.misc.w > 1.01) {
    // Upright flame tongue — cylindrical billboard: wide across the view,
    // stretched along world-up and anchored at p.pos (corner.y + 0.5 →
    // [0,1] so the tongue grows out of the surface).
    world = p.pos + u.camRight * corner.x * p.size
          + vec3f(0.0, 1.0, 0.0) * (corner.y + 0.5) * p.size * p.misc.w;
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
    a = smoothstep(0.45, 0.7, d) * (1.0 - smoothstep(0.85, 1.0, d));
  } else {
    a = 1.0 - smoothstep(0.25, 1.0, d);
  }
  return vec4f(in.color.rgb, in.color.a * a);
}
`;

// ── CPU particle pool (same recipe as liquid-fx) ────────────────────────────
interface P {
  x: number; y: number; z: number;
  vx: number; vy: number; vz: number;
  age: number; life: number;
  s0: number; s1: number;
  r: number; g: number; b: number; a: number;
  grav: number; drag: number;
  flat: boolean; ring: boolean; rot: number; spin: number;
  /** >1 renders as an upright cylindrical-billboard flame tongue. */
  stretch: number;
  additive: boolean;
}
const PART_MAX = 2048;
const PART_STRIDE = 12;

/** Rendered cell — mirror of the sim's wire record + local fade state. */
interface RenderCell {
  id: number;
  x: number; y: number; z: number;
  nx: number; ny: number; nz: number;
  kind: PowderKind;
  amount: number;
  state: TrailCellState;
  power: number;
  /** Hash seed for shader variation. */
  seed: number;
  /** Sim-time-independent char fade (seconds remaining). */
  charT: number;
}

export interface TrailFireLight {
  position: [number, number, number];
  color: [number, number, number];
  intensity: number;
  radius: number;
}

export interface TrailDeltaResult {
  /** Kinds that had ≥1 cell ignite this delta (for SFX). */
  ignitedKinds: PowderKind[];
  /** Cells that appeared (for pour SFX volume). */
  added: number;
}

export class TrailFX {
  private device: GPUDevice;
  private format: GPUTextureFormat;
  private depthFormat: GPUTextureFormat;

  private cells = new Map<number, RenderCell>();
  /** Column → cell ids of every kind (neighbor masks: goo merge + amber strips). */
  private cols = new Map<number, Set<number>>();
  /** Burning cell ids — iterates per-frame for flame emission + lights. */
  private burning = new Set<number>();
  /** Charred cell ids with fade timers. */
  private charred = new Set<number>();

  /** Straight-line ghost: [anchor, end, kind] — null when inactive. */
  private ghost: { a: [number, number, number]; b: [number, number, number]; kind: PowderKind } | null = null;
  private ghostCount = 0;

  private cellPipeline: GPURenderPipeline | null = null;
  private cellUbuf: GPUBuffer | null = null;
  private cellSBuf: GPUBuffer | null = null;
  private cellBg: GPUBindGroup | null = null;
  private lightBuf: GPUBuffer;
  // Shared goo/powder density field (see FIELD_* constants).
  private fieldTex: GPUTexture | null = null;
  private fieldView: GPUTextureView | null = null;
  private fieldSampler: GPUSampler | null = null;
  private _fieldRect = new Float32Array(4); // origin.x, origin.z, 1/extent.x, 1/extent.z
  private _fieldUpW = 0;
  private _fieldUpH = 0;
  private _fG = new Float32Array(FIELD_TEX * FIELD_TEX);
  private _fP = new Float32Array(FIELD_TEX * FIELD_TEX);
  private _fEnc = new Uint8Array(FIELD_TEX * FIELD_TEX * 4);
  private cellLightBg: GPUBindGroup | null = null;
  private _cellData = new Float32Array(CELL_BUF_MAX * CELL_STRIDE);
  private cellCount = 0;
  private cellDirty = true;

  private partPipelineAdd: GPURenderPipeline | null = null;
  private partPipelineAlpha: GPURenderPipeline | null = null;
  private partUbuf: GPUBuffer | null = null;
  private partSBuf: GPUBuffer | null = null;
  private partBg: GPUBindGroup | null = null;
  private particles: P[] = [];
  private _partData = new Float32Array(PART_MAX * PART_STRIDE);

  /** Per-portal-view resources (index view-1). */
  private viewCellRes: ({ ubuf: GPUBuffer; bg: GPUBindGroup } | null)[] = [null, null];
  private viewPartRes: ({ ubuf: GPUBuffer; bg: GPUBindGroup } | null)[] = [null, null];

  private time = 0;

  constructor(device: GPUDevice, format: GPUTextureFormat, depthFormat: GPUTextureFormat,
    lightBuf: GPUBuffer) {
    this.device = device;
    this.format = format;
    this.depthFormat = depthFormat;
    this.lightBuf = lightBuf;
    this.buildPipelines();
  }

  dispose(): void {
    this.cellUbuf?.destroy(); this.cellUbuf = null;
    this.cellSBuf?.destroy(); this.cellSBuf = null;
    this.partUbuf?.destroy(); this.partUbuf = null;
    this.partSBuf?.destroy(); this.partSBuf = null;
    for (const r of this.viewCellRes.values()) r?.ubuf.destroy();
    for (const r of this.viewPartRes.values()) r?.ubuf.destroy();
    this.viewCellRes = [null, null]; this.viewPartRes = [null, null];
    this.cellPipeline = null; this.partPipelineAdd = null; this.partPipelineAlpha = null;
    this.cellBg = null; this.partBg = null; this.cellLightBg = null;
    this.fieldTex?.destroy(); this.fieldTex = null;
    this.fieldView = null; this.fieldSampler = null;
    this._fieldUpW = 0; this._fieldUpH = 0;
    this.cells.clear(); this.cols.clear(); this.burning.clear(); this.charred.clear();
    this.particles = [];
  }

  private buildPipelines(): void {
    const device = this.device;

    // Trail cells — alpha-blended decals, depth-tested with a small depth
    // bias pulling them off the host surface (no z-fighting).
    this.cellUbuf = device.createBuffer({ label: "trail-u", size: 96, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    this.cellSBuf = device.createBuffer({ label: "trail-cells", size: this._cellData.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
    this.fieldTex = device.createTexture({
      label: "trail-field", size: { width: FIELD_TEX, height: FIELD_TEX },
      format: "rgba8unorm",
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
    this.fieldView = this.fieldTex.createView();
    this.fieldSampler = device.createSampler({
      label: "trail-field-s", magFilter: "linear", minFilter: "linear",
      addressModeU: "clamp-to-edge", addressModeV: "clamp-to-edge",
    });
    const cellShader = device.createShaderModule({ label: "trail-cells", code: TRAIL_SHADER });
    this.cellPipeline = device.createRenderPipeline({
      label: "trail-cells", layout: "auto",
      vertex: { module: cellShader, entryPoint: "vs" },
      fragment: {
        module: cellShader, entryPoint: "fs",
        targets: [{
          format: this.format,
          blend: {
            color: { srcFactor: "src-alpha", dstFactor: "one-minus-src-alpha", operation: "add" },
            alpha: { srcFactor: "one", dstFactor: "one-minus-src-alpha", operation: "add" },
          },
        }],
      },
      primitive: { topology: "triangle-list", cullMode: "none" },
      depthStencil: {
        format: this.depthFormat, depthWriteEnabled: false, depthCompare: "less-equal",
        depthBias: -2, depthBiasSlopeScale: -2,
      },
    });
    this.cellBg = device.createBindGroup({
      label: "trail-cell-bg", layout: this.cellPipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: this.cellUbuf } },
        { binding: 1, resource: { buffer: this.cellSBuf } },
        { binding: 2, resource: this.fieldView },
        { binding: 3, resource: this.fieldSampler },
      ],
    });
    // Frame-global lighting (sun + hemisphere) — shared across all views.
    this.cellLightBg = device.createBindGroup({
      label: "trail-lighting-bg", layout: this.cellPipeline.getBindGroupLayout(1),
      entries: [{ binding: 0, resource: { buffer: this.lightBuf } }],
    });

    // Trail particles — same two-blend layout as liquid-fx.
    this.partUbuf = device.createBuffer({ label: "trail-part-u", size: 96, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    this.partSBuf = device.createBuffer({ label: "trail-part-instances", size: this._partData.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
    const shader = device.createShaderModule({ label: "trail-particles", code: TRAIL_PART_SHADER });
    const mkPipeline = (blend: "add" | "alpha"): GPURenderPipeline => device.createRenderPipeline({
      label: `trail-particles-${blend}`, layout: "auto",
      vertex: { module: shader, entryPoint: "vs" },
      fragment: {
        module: shader, entryPoint: "fs",
        targets: [{
          format: this.format,
          blend: blend === "add"
            ? { color: { srcFactor: "src-alpha", dstFactor: "one", operation: "add" }, alpha: { srcFactor: "one", dstFactor: "one", operation: "add" } }
            : { color: { srcFactor: "src-alpha", dstFactor: "one-minus-src-alpha", operation: "add" }, alpha: { srcFactor: "one", dstFactor: "one-minus-src-alpha", operation: "add" } },
        }],
      },
      primitive: { topology: "triangle-list" },
      depthStencil: { format: this.depthFormat, depthWriteEnabled: false, depthCompare: "less" },
    });
    this.partPipelineAdd = mkPipeline("add");
    this.partPipelineAlpha = mkPipeline("alpha");
    this.partBg = device.createBindGroup({
      label: "trail-part-bg", layout: this.partPipelineAlpha.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: this.partUbuf } },
        { binding: 1, resource: { buffer: this.partSBuf } },
      ],
    });
  }

  // ── Sim events ────────────────────────────────────────────────────────────

  /** Apply a cell delta; returns what changed (for SFX routing). */
  applyDelta(d: TrailDeltaData): TrailDeltaResult {
    const ignited = new Set<PowderKind>();
    let added = 0;
    for (let i = 0; i < d.removes.length; i++) this.removeCell(d.removes[i]);
    for (let i = 0; i < d.upserts.length; i++) {
      const w = d.upserts[i];
      let c = this.cells.get(w.id);
      if (!c) {
        c = {
          id: w.id, x: 0, y: 0, z: 0, nx: 0, ny: 1, nz: 0,
          kind: w.kind, amount: 1, state: TrailCellState.Idle, power: 0,
          seed: this.hashSeed(w.id), charT: 0,
        };
        this.cells.set(w.id, c);
        const key = trailColKey(trailCol(w.x), trailCol(w.z));
        let s = this.cols.get(key);
        if (!s) { s = new Set(); this.cols.set(key, s); }
        s.add(w.id);
        added++;
      } else if (trailCol(c.x) !== trailCol(w.x) || trailCol(c.z) !== trailCol(w.z)) {
        // Anchored cell moved columns — re-index for neighbor masks.
        const oldKey = trailColKey(trailCol(c.x), trailCol(c.z));
        const os = this.cols.get(oldKey);
        if (os) { os.delete(c.id); if (os.size === 0) this.cols.delete(oldKey); }
        const newKey = trailColKey(trailCol(w.x), trailCol(w.z));
        let s = this.cols.get(newKey);
        if (!s) { s = new Set(); this.cols.set(newKey, s); }
        s.add(c.id);
      }
      c.x = w.x; c.y = w.y; c.z = w.z;
      c.nx = w.nx; c.ny = w.ny; c.nz = w.nz;
      c.amount = w.amount; c.power = w.power;
      if (w.state !== c.state) {
        if (w.state === TrailCellState.Burning && c.state === TrailCellState.Idle) {
          this.burning.add(c.id);
          ignited.add(c.kind);
          this.spawnIgnitionFlash(c);
        } else if (w.state === TrailCellState.Charred) {
          this.burning.delete(c.id);
          c.charT = 1.4;
          this.charred.add(c.id);
          // Puff of smoke where the flame died.
          this.spawn({
            x: c.x, y: c.y + 0.08, z: c.z, vx: 0, vy: 0.5, vz: 0,
            age: 0, life: 0.9, s0: 0.15, s1: 0.7,
            r: 0.2, g: 0.19, b: 0.18, a: 0.3,
            grav: -0.4, drag: 0.98, flat: false, ring: false,
            rot: Math.random() * 6.28, spin: 1, stretch: 0, additive: false,
          });
        }
        c.state = w.state;
      }
      this.cellDirty = true;
    }
    return { ignitedKinds: [...ignited], added };
  }

  /** Full wipe (clear all / load). */
  reset(): void {
    this.cells.clear(); this.cols.clear();
    this.burning.clear(); this.charred.clear();
    this.ghost = null; this.ghostCount = 0;
    this.cellDirty = true;
  }

  /** Update the straight-line ghost (null clears). */
  setLineGhost(a: [number, number, number] | null, b: [number, number, number] | null, kind: PowderKind): void {
    if (!a || !b) {
      if (this.ghost) { this.ghost = null; this.ghostCount = 0; this.cellDirty = true; }
      return;
    }
    this.ghost = { a, b, kind };
    this.cellDirty = true;
  }

  /** Live cell count (inspectables / HUD). */
  cellTotal(): number { return this.cells.size; }
  burningTotal(): number { return this.burning.size; }
  /** Per-kind counts + cell dump (automation/QA). */
  cellDump(): { counts: Record<string, number>; cells: unknown[] } {
    const counts: Record<string, number> = {};
    const cells: unknown[] = [];
    for (const c of this.cells.values()) {
      counts[c.kind] = (counts[c.kind] ?? 0) + 1;
      cells.push({ id: c.id, kind: c.kind, x: c.x, y: c.y, z: c.z, amount: c.amount, state: c.state });
    }
    return { counts, cells };
  }

  private hashSeed(id: number): number {
    return ((id * 2654435761) >>> 0) % 1000 / 1000;
  }

  private removeCell(id: number): void {
    const c = this.cells.get(id);
    if (!c) return;
    this.cells.delete(id);
    this.burning.delete(id);
    this.charred.delete(id);
    const key = trailColKey(trailCol(c.x), trailCol(c.z));
    const s = this.cols.get(key);
    if (s) { s.delete(id); if (s.size === 0) this.cols.delete(key); }
    this.cellDirty = true;
  }

  // ── Particles ─────────────────────────────────────────────────────────────

  private spawn(p: P): void {
    if (this.particles.length >= PART_MAX) this.particles.shift();
    this.particles.push(p);
  }

  private spawnIgnitionFlash(c: RenderCell): void {
    const def = powderKind(c.kind);
    const fuse = c.kind === "gunpowder";
    // Initial pop — bright flash + a few sparks/embers.
    this.spawn({
      x: c.x, y: c.y + 0.04, z: c.z, vx: 0, vy: 0.3, vz: 0,
      age: 0, life: fuse ? 0.15 : 0.3,
      s0: fuse ? 0.25 : 0.4, s1: fuse ? 0.05 : 0.7,
      r: 1.0, g: fuse ? 0.9 : 0.6, b: fuse ? 0.7 : 0.2, a: 0.9,
      grav: 0, drag: 1, flat: false, ring: false, rot: 0, spin: 0, stretch: 0, additive: true,
    });
    const n = fuse ? 6 : 3;
    for (let i = 0; i < n; i++) {
      const a = Math.random() * Math.PI * 2;
      this.spawn({
        x: c.x, y: c.y + 0.03, z: c.z,
        vx: Math.cos(a) * (0.4 + Math.random() * 0.8),
        vy: fuse ? 1.2 + Math.random() * 2 : 0.6 + Math.random() * 1.2,
        vz: Math.sin(a) * (0.4 + Math.random() * 0.8),
        age: 0, life: fuse ? 0.2 + Math.random() * 0.2 : 0.3 + Math.random() * 0.3,
        s0: 0.05 + Math.random() * 0.05, s1: 0.01,
        r: 1.0, g: fuse ? 0.85 : 0.5 + Math.random() * 0.3, b: fuse ? 0.5 : 0.1,
        a: 0.95, grav: fuse ? 6 : -1.5, drag: 0.96,
        flat: false, ring: false, rot: 0, spin: 0, stretch: 0, additive: true,
      });
    }
    void def;
  }

  /** Continuous flame + smoke emission from burning cells (rate-throttled
   *  when many cells burn at once so the pool doesn't empty instantly). */
  private emitBurning(dt: number): void {
    if (this.burning.size === 0) return;
    // Global throttle: ~700 particles/sec total across all burning cells.
    const rate = Math.min(1, 700 / Math.max(1, this.burning.size * 30));
    for (const id of this.burning.values()) {
      const c = this.cells.get(id);
      if (!c) continue;
      const def = powderKind(c.kind);
      const fuse = c.kind === "gunpowder";
      // Flame tongue.
      if (Math.random() < rate * dt * (fuse ? 40 : 26) * Math.min(1.4, c.amount)) {
        this.spawn({
          x: c.x + (Math.random() - 0.5) * TRAIL_CELL * 0.6,
          y: c.y + 0.02, z: c.z + (Math.random() - 0.5) * TRAIL_CELL * 0.6,
          vx: (Math.random() - 0.5) * 0.3,
          vy: fuse ? 0.8 + Math.random() * 1.2 : 0.9 + Math.random() * 1.1 * Math.min(1.5, c.amount),
          vz: (Math.random() - 0.5) * 0.3,
          age: 0, life: fuse ? 0.25 + Math.random() * 0.2 : 0.35 + Math.random() * 0.4,
          s0: (fuse ? 0.08 : 0.12) + Math.random() * 0.1 * Math.min(1.5, c.amount),
          s1: 0.02,
          r: 1.0, g: fuse ? 0.7 + Math.random() * 0.25 : 0.42 + Math.random() * 0.3,
          b: fuse ? 0.3 : 0.05, a: 0.9,
          grav: fuse ? 1 : -2.5, drag: 0.97,
          flat: false, ring: false,
          rot: Math.random() * 6.28, spin: (Math.random() - 0.5) * (fuse ? 6 : 3),
          // Gasoline tongues render as upright stretched flames.
          stretch: fuse ? 0 : 2.3 + Math.random() * 1.3,
          additive: true,
        });
        // Gasoline gets a small white-hot core licking up inside the tongue.
        if (!fuse && Math.random() < 0.3) {
          this.spawn({
            x: c.x, y: c.y + 0.02, z: c.z,
            vx: 0, vy: 1.1 + Math.random() * 0.8, vz: 0,
            age: 0, life: 0.25 + Math.random() * 0.25,
            s0: 0.05 + Math.random() * 0.05, s1: 0.01,
            r: 1.0, g: 0.8, b: 0.45, a: 0.8,
            grav: -2.5, drag: 0.97,
            flat: false, ring: false, rot: 0, spin: 0,
            stretch: 2.6 + Math.random() * 1.2,
            additive: true,
          });
        }
      }
      // Smoke — gasoline smoke is thick + dark, gunpowder's is thin + gray.
      if (Math.random() < rate * dt * (fuse ? 8 : 10)) {
        this.spawn({
          x: c.x, y: c.y + 0.1, z: c.z,
          vx: (Math.random() - 0.5) * 0.3, vy: 0.7 + Math.random() * 0.7, vz: (Math.random() - 0.5) * 0.3,
          age: 0, life: 1.2 + Math.random() * 1.2,
          s0: 0.1, s1: 0.6 + Math.random() * 0.5,
          r: fuse ? 0.35 : 0.12, g: fuse ? 0.34 : 0.11, b: fuse ? 0.33 : 0.1, a: fuse ? 0.22 : 0.3,
          grav: -0.8, drag: 0.99, flat: false, ring: false,
          rot: Math.random() * 6.28, spin: (Math.random() - 0.5) * 1.5, stretch: 0, additive: false,
        });
      }
      void def;
    }
    // Powered amberstone glimmers occasionally.
    for (const c of this.cells.values()) {
      if (c.kind !== "amberstone" || c.power <= 0.05) continue;
      if (Math.random() < c.power * dt * 0.5) {
        this.spawn({
          x: c.x + (Math.random() - 0.5) * 0.15, y: c.y + 0.03, z: c.z + (Math.random() - 0.5) * 0.15,
          vx: 0, vy: 0.25 + Math.random() * 0.3, vz: 0,
          age: 0, life: 0.3 + Math.random() * 0.3,
          s0: 0.03, s1: 0.008,
          r: 1.0, g: 0.4, b: 0.1, a: 0.8,
          grav: 0, drag: 1, flat: false, ring: false, rot: 0, spin: 0, stretch: 0, additive: true,
        });
      }
    }
  }

  /** Fire-glow lights from burning cells (≤3, spread along the trail). */
  collectFireLights(out: TrailFireLight[]): void {
    if (this.burning.size === 0) return;
    const stride = Math.max(1, Math.ceil(this.burning.size / 3));
    let i = 0;
    for (const id of this.burning.values()) {
      if ((i++ % stride) !== 0) continue;
      if (out.length >= 8) return; // reserve light slots for prop fires
      const c = this.cells.get(id);
      if (!c) continue;
      const flicker = 0.75 + 0.25 * Math.sin(this.time * 31 + id);
      out.push({
        position: [c.x, c.y + 0.25, c.z],
        color: [1.0, 0.55, 0.15],
        intensity: (0.8 + Math.min(1.5, c.amount) * 0.8) * flicker,
        radius: 3.5 + Math.min(2, c.amount),
      });
    }
  }

  // ── Per-frame update ──────────────────────────────────────────────────────

  update(dt: number): void {
    this.time += dt;
    this.emitBurning(dt);
    // Charred cells count down to removal (sim removes them too — this is
    // just the local mirror catching edge cases).
    for (const id of this.charred.values()) {
      const c = this.cells.get(id);
      if (!c) { this.charred.delete(id); continue; }
      c.charT -= dt;
      if (c.charT <= 0) this.removeCell(id);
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

  // ── Packing ─────────────────────────────────────────────────────────────

  /** 8-dir same-kind neighbor mask — drives goo merging (gas/powder erode
   *  only edges with no same-kind neighbor) and amberstone strips. Bits
   *  0-3 are the cardinal directions, 4-7 the diagonals (fills corner
   *  notches between diagonally-adjacent cells). */
  private neighborMask(c: RenderCell): number {
    const ix = trailCol(c.x), iz = trailCol(c.z);
    let mask = 0;
    const dirs: Array<[number, number, number]> = [
      [1, 0, 1], [-1, 0, 2], [0, 1, 4], [0, -1, 8],
      [1, 1, 16], [1, -1, 32], [-1, 1, 64], [-1, -1, 128],
    ];
    for (const [ox, oz, bit] of dirs.values()) {
      const s = this.cols.get(trailColKey(ix + ox, iz + oz));
      if (!s) continue;
      for (const id of s.values()) {
        const o = this.cells.get(id);
        if (o && o.kind === c.kind && Math.abs(o.y - c.y) < TRAIL_CELL * 1.5) { mask |= bit; break; }
      }
    }
    return mask;
  }

  /** Heap info for gunpowder cells: bit 9 = local max (the cell that grows
   *  the mound), bits 10-13 = same-kind 8-neighbor count (mound size
   *  bonus), bits 14+ = local heap total in quarter-units (same column
   *  stack + 8 neighbors at the same level — mirrors the sim's detonation
   *  metric, so the mound grows with the pile instead of saturating at
   *  the per-cell cap). Packed into misc.w above the mask + ghost bit. */
  private moundBits(c: RenderCell): number {
    if (c.kind !== "gunpowder") return 0;
    const ix = trailCol(c.x), iz = trailCol(c.z);
    let peak = 1, ncnt = 0;
    let heap = c.amount;
    const own = this.cols.get(trailColKey(ix, iz));
    if (own) {
      for (const id of own.values()) {
        const o = this.cells.get(id);
        if (o && o !== c && o.kind === c.kind) heap += o.amount;
      }
    }
    for (let ox = -1; ox <= 1; ox++) {
      for (let oz = -1; oz <= 1; oz++) {
        if (ox === 0 && oz === 0) continue;
        const s = this.cols.get(trailColKey(ix + ox, iz + oz));
        if (!s) continue;
        for (const id of s.values()) {
          const o = this.cells.get(id);
          if (!o || o.kind !== c.kind || Math.abs(o.y - c.y) >= TRAIL_CELL * 1.5) continue;
          ncnt++;
          heap += o.amount;
          if (o.amount > c.amount + 0.01) peak = 0;
        }
      }
    }
    // Sparse deposits never mound — a lone "peak" in a thin trail is just
    // noise and renders as a stray dark patch.
    if (ncnt < 3) peak = 0;
    return (peak << 9) | (Math.min(15, ncnt) << 10)
         | (Math.min(0x3FFFF, Math.round(heap * 4)) << 14);
  }

  private packCells(): void {
    const data = this._cellData;
    // Goo/powder splat points for the shared density field — collected
    // while packing so the field matches the rendered cell set exactly.
    const goo: { wx: number; wz: number; ch: number; w: number }[] = [];
    let n = 0;
    for (const c of this.cells.values()) {
      if (n >= TRAIL_MAX_CELLS) break;
      const def = powderKind(c.kind);
      const o = n * CELL_STRIDE;
      // Snap the decal to its column center — cells can sit anywhere within
      // a column, and unsnapped quads leave rasterization gaps when two
      // adjacent-column cells happen to sit near far edges. A ±1mm y-jitter
      // breaks the exact co-planarity that z-fights in overlap strips.
      const mb = this.moundBits(c);
      let quad = c.kind === "amberstone" ? TRAIL_CELL * 1.02 : BLOB_QUAD;
      if (c.kind === "gunpowder" && ((mb >> 9) & 1) === 1) {
        // The mound cone can outgrow the stock decal quad on big heaps —
        // widen this cell's quad so the dome skirt isn't clipped.
        const heap = ((mb >> 14) & 0x3ffff) * 0.25;
        const coneR = Math.min(0.3, TRAIL_CELL * (0.9 + heap * 0.016));
        quad = Math.min(0.85, Math.max(quad, coneR * 2.6));
      }
      data[o] = trailColCenter(trailCol(c.x));
      data[o + 1] = c.y + (Math.abs(c.seed * 73.13) % 1 - 0.5) * 0.0024;
      data[o + 2] = trailColCenter(trailCol(c.z));
      data[o + 3] = quad;
      data[o + 4] = c.nx; data[o + 5] = c.ny; data[o + 6] = c.nz;
      data[o + 7] = c.seed;
      data[o + 8] = def.color[0]; data[o + 9] = def.color[1]; data[o + 10] = def.color[2];
      data[o + 11] = def.opacity;
      data[o + 12] = KIND_CODE[c.kind];
      // Gasoline + gunpowder reuse the channel as fill fraction (drives blob
      // radius / mound height); amberstone keeps its glow power level.
      data[o + 14] = c.kind === "amberstone"
        ? c.power
        : Math.min(1, (c.amount - 1) / Math.max(1e-6, def.cellCap - 1));
      // The 8-dir mask only matters for amberstone strips now — goo/powder
      // coverage comes from the shared field — but it costs nothing to keep
      // packing it for all kinds.
      data[o + 13] = c.state;
      data[o + 15] = this.neighborMask(c) | mb;
      if (c.kind !== "amberstone") {
        goo.push({ wx: data[o], wz: data[o + 2], ch: c.kind === "gasoline" ? 0 : 1, w: 1 });
      }
      n++;
    }
    this.cellCount = n;
    // Ghost preview instances packed after the live cells.
    let g = 0;
    if (this.ghost) {
      const { a, b, kind } = this.ghost;
      const def = powderKind(kind);
      const dx = b[0] - a[0], dy = b[1] - a[1], dz = b[2] - a[2];
      const dist = Math.hypot(dx, dy, dz);
      const steps = Math.min(GHOST_MAX - 1, Math.max(1, Math.ceil(dist / (TRAIL_CELL * 0.8))));
      // Directional neighbor bits along the dominant axis — the preview
      // merges into a ribbon instead of a dashed line of dots.
      const alongX = Math.abs(dx) >= Math.abs(dz);
      const fwdBit = alongX ? (dx >= 0 ? 1 : 2) : (dz >= 0 ? 4 : 8);
      const backBit = alongX ? (dx >= 0 ? 2 : 1) : (dz >= 0 ? 8 : 4);
      for (let i = 0; i <= steps && g < GHOST_MAX; i++) {
        const t = i / steps;
        const o = (GHOST_BASE + g) * CELL_STRIDE;
        data[o] = a[0] + dx * t;
        data[o + 1] = a[1] + dy * t + 0.02;
        data[o + 2] = a[2] + dz * t;
        data[o + 3] = BLOB_QUAD;
        data[o + 4] = 0; data[o + 5] = 1; data[o + 6] = 0;
        data[o + 7] = 0.5;
        data[o + 8] = def.color[0]; data[o + 9] = def.color[1]; data[o + 10] = def.color[2];
        data[o + 11] = def.opacity;
        data[o + 12] = KIND_CODE[kind];
        data[o + 13] = 0;
        data[o + 14] = def.id === "amberstone" ? 0.6 : 0;
        data[o + 15] = 256 | (i < steps ? fwdBit : 0) | (i > 0 ? backBit : 0);
        if (kind !== "amberstone") {
          goo.push({ wx: data[o], wz: data[o + 2], ch: kind === "gasoline" ? 0 : 1, w: 0.9 });
        }
        g++;
      }
    }
    this.ghostCount = g;
    const total = n + g;
    this.device.queue.writeBuffer(this.cellSBuf!, 0, data.subarray(0, total * CELL_STRIDE) as Float32Array<ArrayBuffer>);
    this.uploadField(goo);
    this.cellDirty = false;
  }

  /**
   * Splat goo/powder column occupancy as gaussians into the shared density
   * texture and upload it. Every fragment of every cell quad samples this
   * one field — coverage is a continuous isocontour, so deposits glob
   * together with no per-cell shapes or seams.
   */
  private uploadField(goo: { wx: number; wz: number; ch: number; w: number }[]): void {
    if (!this.fieldTex) return;
    let x0 = Infinity, z0 = Infinity, x1 = -Infinity, z1 = -Infinity;
    for (let i = 0; i < goo.length; i++) {
      const p = goo[i];
      if (p.wx < x0) x0 = p.wx;
      if (p.wx > x1) x1 = p.wx;
      if (p.wz < z0) z0 = p.wz;
      if (p.wz > z1) z1 = p.wz;
    }
    if (!goo.length) { x0 = 0; z0 = 0; x1 = TRAIL_CELL; z1 = TRAIL_CELL; }
    const pad = FIELD_PAD * TRAIL_CELL;
    x0 -= pad; z0 -= pad; x1 += pad; z1 += pad;
    // Square texels sized to the larger extent; origin snapped to the world
    // texel grid so successive repacks don't shimmer the contour.
    const texel = Math.max(FIELD_MIN_TEXEL, (x1 - x0) / FIELD_TEX, (z1 - z0) / FIELD_TEX);
    const ox = Math.floor(x0 / texel) * texel;
    const oz = Math.floor(z0 / texel) * texel;
    const W = Math.min(FIELD_TEX, Math.ceil((x1 - ox) / texel));
    const H = Math.min(FIELD_TEX, Math.ceil((z1 - oz) / texel));

    const fg = this._fG, fp = this._fP;
    fg.fill(0); fp.fill(0);
    const reach = FIELD_REACH * TRAIL_CELL;
    const rt = Math.ceil(reach / texel);
    // Squared-distance weight LUTs (one per channel sigma) — splat centers
    // snap to the texel grid so every tap is a lookup instead of an exp()
    // (repacks run per cell-set change, and the finer texels multiply the
    // per-splat write count).
    const luts = FIELD_SIGMA.map((s) => {
      const lut = new Float32Array(rt * rt + 1);
      const invS2 = 1 / (s * s * TRAIL_CELL * TRAIL_CELL);
      for (let d2 = 0; d2 <= rt * rt; d2++) lut[d2] = Math.exp(-d2 * texel * texel * invS2);
      return lut;
    });
    const fields = [fg, fp];
    for (let i = 0; i < goo.length; i++) {
      const p = goo[i];
      const arr = fields[p.ch];
      const lut = luts[p.ch];
      const gx = Math.round((p.wx - ox) / texel), gz = Math.round((p.wz - oz) / texel);
      const tx0 = Math.max(0, gx - rt), tx1 = Math.min(W - 1, gx + rt);
      const tz0 = Math.max(0, gz - rt), tz1 = Math.min(H - 1, gz + rt);
      for (let tz = tz0; tz <= tz1; tz++) {
        const dz = tz - gz;
        const row = tz * FIELD_TEX;
        const dz2 = dz * dz;
        for (let tx = tx0; tx <= tx1; tx++) {
          const dx = tx - gx;
          const w = lut[dx * dx + dz2];
          if (w > 1e-4) arr[row + tx] += p.w * w;
        }
      }
    }
    const enc = this._fEnc;
    enc.fill(0);
    for (let z = 0; z < H; z++) {
      for (let x = 0; x < W; x++) {
        const i = z * FIELD_TEX + x;
        enc[i * 4] = Math.min(255, (fg[i] / FIELD_NORM) * 255);
        enc[i * 4 + 1] = Math.min(255, (fp[i] / FIELD_NORM) * 255);
      }
    }
    // Upload the union of the current + previously-written region so stale
    // splats from an older layout can't leak into clamps at the rect edge.
    const upW = Math.max(W, this._fieldUpW), upH = Math.max(H, this._fieldUpH);
    this.device.queue.writeTexture(
      { texture: this.fieldTex },
      enc,
      { bytesPerRow: FIELD_TEX * 4, rowsPerImage: upH },
      { width: upW, height: upH },
    );
    this._fieldUpW = upW; this._fieldUpH = upH;
    this._fieldRect[0] = ox; this._fieldRect[1] = oz;
    // uv spans the whole 512² texture; the written data only fills the
    // first W×H texels, so the divisor is FIELD_TEX * texel, not W * texel.
    this._fieldRect[2] = 1 / (FIELD_TEX * texel);
    this._fieldRect[3] = 1 / (FIELD_TEX * texel);
  }

  // ── Draw ──────────────────────────────────────────────────────────────────

  private viewCell(view: number): { ubuf: GPUBuffer; bg: GPUBindGroup } | null {
    const i = view - 1;
    let r = this.viewCellRes[i];
    if (!r && this.cellPipeline && this.cellSBuf) {
      const ubuf = this.device.createBuffer({
        label: `trail-u-v${i}`, size: 96,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
      });
      const bg = this.device.createBindGroup({
        label: `trail-cell-bg-v${i}`,
        layout: this.cellPipeline.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: ubuf } },
          { binding: 1, resource: { buffer: this.cellSBuf } },
          { binding: 2, resource: this.fieldView! },
          { binding: 3, resource: this.fieldSampler! },
        ],
      });
      r = this.viewCellRes[i] = { ubuf, bg };
    }
    return r;
  }

  private viewPart(view: number): { ubuf: GPUBuffer; bg: GPUBindGroup } | null {
    const i = view - 1;
    let r = this.viewPartRes[i];
    if (!r && this.partPipelineAlpha && this.partSBuf) {
      const ubuf = this.device.createBuffer({
        label: `trail-part-u-v${i}`, size: 96,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
      });
      const bg = this.device.createBindGroup({
        label: `trail-part-bg-v${i}`,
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

  /** Trail decals + particles. Call inside the transparent pass after liquids. */
  renderTrails(pass: GPURenderPassEncoder, viewProj: Float32Array, cameraPos: [number, number, number],
    camRight: [number, number, number], camUp: [number, number, number], view = 0): void {
    // Repack only when the cell set / ghost changed (static trails are free).
    if (this.cellDirty) this.packCells();
    let cellUbuf = this.cellUbuf;
    let cellBg = this.cellBg;
    if (view > 0) {
      const r = this.viewCell(view);
      if (!r) return;
      cellUbuf = r.ubuf; cellBg = r.bg;
    }
    const total = this.cellCount + this.ghostCount;
    if (total > 0 && this.cellPipeline && cellUbuf && cellBg) {
      const u = new Float32Array(24);
      u.set(viewProj, 0);
      u[16] = cameraPos[0]; u[17] = cameraPos[1]; u[18] = cameraPos[2];
      u[19] = this.time;
      u.set(this._fieldRect, 20);
      this.device.queue.writeBuffer(cellUbuf, 0, u);
      pass.setPipeline(this.cellPipeline);
      pass.setBindGroup(0, cellBg);
      if (this.cellLightBg) pass.setBindGroup(1, this.cellLightBg);
      // Two draws: all flat decal quads first, then every mound shell.
      // The transparent pass doesn't write depth, so a single interleaved
      // draw lets a later instance's flat quad blend OVER an earlier
      // pile's dome — the heap disappears under its own powder texture.
      pass.draw(6, total, 0, 0);
      pass.draw(CELL_VERTS - 6, total, 6, 0);
    }

    // Particles.
    if (this.particles.length === 0 || !this.partUbuf || !this.partBg) return;
    let partUbuf = this.partUbuf;
    let partBg = this.partBg;
    if (view > 0) {
      const r = this.viewPart(view);
      if (!r) return;
      partUbuf = r.ubuf; partBg = r.bg;
    }
    const u = new Float32Array(24);
    u.set(viewProj, 0);
    u[16] = camRight[0]; u[17] = camRight[1]; u[18] = camRight[2];
    u[20] = camUp[0]; u[21] = camUp[1]; u[22] = camUp[2];
    this.device.queue.writeBuffer(partUbuf, 0, u);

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
      data[o + 10] = p.rot; data[o + 11] = p.stretch;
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
      data[o + 10] = p.rot; data[o + 11] = p.stretch;
      nAdd++;
    }
    this.device.queue.writeBuffer(this.partSBuf!, 0, data.subarray(0, (nAlpha + nAdd) * PART_STRIDE) as Float32Array<ArrayBuffer>);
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
}
