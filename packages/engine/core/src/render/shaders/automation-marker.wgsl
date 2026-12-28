// automation-marker.wgsl — fullscreen procedurally-drawn chrome that marks a
// frame as produced by an automation-harness instance: a magenta frame border
// plus a top-left "AUTOMATION" chip. Everything is computed in the fragment
// shader from pixel coords; the only inputs are the surface size and the
// baked text-mask texture (glyph pixels in .r, 1:1 pixel mapping).

struct Uniforms {
  surfaceSize: vec2<f32>,
  textSize: vec2<f32>,
};

@group(0) @binding(0) var<uniform> u: Uniforms;
@group(0) @binding(1) var textMask: texture_2d<f32>;
@group(0) @binding(2) var textSampler: sampler;

const BORDER_W: f32 = 3.0;
const MAGENTA: vec3<f32> = vec3<f32>(1.0, 0.0, 1.0);
const CHIP_X: f32 = 10.0;
const CHIP_Y: f32 = 10.0;
const CHIP_PAD_X: f32 = 8.0;
const CHIP_PAD_Y: f32 = 6.0;

struct VertexOutput {
  @builtin(position) clipPos: vec4<f32>,
};

@vertex
fn vs_main(@builtin(vertex_index) vi: u32) -> VertexOutput {
  var p = array<vec2<f32>, 3>(
    vec2(-1.0, -1.0), vec2(3.0, -1.0), vec2(-1.0, 3.0),
  );
  var o: VertexOutput;
  o.clipPos = vec4(p[vi], 0.0, 1.0);
  return o;
}

@fragment
fn fs_main(input: VertexOutput) -> @location(0) vec4<f32> {
  let px = input.clipPos.xy;
  let chipW = u.textSize.x + CHIP_PAD_X * 2.0;
  let chipH = u.textSize.y + CHIP_PAD_Y * 2.0;
  let inChipX = px.x >= CHIP_X && px.x < CHIP_X + chipW;
  let inChipY = px.y >= CHIP_Y && px.y < CHIP_Y + chipH;

  if (inChipX && inChipY) {
    let lx = px.x - CHIP_X;
    let ly = px.y - CHIP_Y;
    // Text glyphs — opaque magenta where the mask is lit.
    let tx = lx - CHIP_PAD_X;
    let ty = ly - CHIP_PAD_Y;
    if (tx >= 0.0 && tx < u.textSize.x && ty >= 0.0 && ty < u.textSize.y) {
      let uv = vec2<f32>((tx + 0.5) / u.textSize.x, (ty + 0.5) / u.textSize.y);
      let mask = textureSampleLevel(textMask, textSampler, uv, 0.0).r;
      if (mask > 0.5) {
        return vec4<f32>(MAGENTA, 1.0);
      }
    }
    // 1px outline.
    if (lx < 1.0 || ly < 1.0 || lx >= chipW - 1.0 || ly >= chipH - 1.0) {
      return vec4<f32>(MAGENTA, 0.95);
    }
    // Dark translucent backing.
    return vec4<f32>(0.0, 0.0, 0.0, 0.72);
  }

  // Frame border around the whole surface.
  if (px.x < BORDER_W || px.y < BORDER_W ||
      px.x >= u.surfaceSize.x - BORDER_W || px.y >= u.surfaceSize.y - BORDER_W) {
    return vec4<f32>(MAGENTA, 0.85);
  }

  discard;
}
