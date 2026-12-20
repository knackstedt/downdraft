// IBL System Tests — shader chunk generation, bind group layout, and integration validation.

import { describe, it } from "bun:test";

// ─── GPU Global Polyfills ───────────────────────────────────────────────────
// Bun doesn't have WebGPU globals; polyfill the ones used at module-level in imported files.
const GPU_SHADER_STAGE = { VERTEX: 0x1, FRAGMENT: 0x8, COMPUTE: 0x2 } as const;
const GPU_BUFFER_USAGE = { UNIFORM: 0x40, STORAGE: 0x80, COPY_DST: 0x8, COPY_SRC: 0x4, MAP_READ: 0x1, INDEX: 0x10, VERTEX: 0x20 } as const;
const GPU_TEXTURE_USAGE = { TEXTURE_BINDING: 0x8, COPY_DST: 0x4, COPY_SRC: 0x1, RENDER_ATTACHMENT: 0x10, STORAGE_BINDING: 0x100 } as const;

(globalThis as any).GPUShaderStage = GPU_SHADER_STAGE;
(globalThis as any).GPUBufferUsage = GPU_BUFFER_USAGE;
(globalThis as any).GPUTextureUsage = GPU_TEXTURE_USAGE;

// ─── Shader Chunk Generation Tests ─────────────────────────────────────────

async function testShaderChunkWithLUT() {
  const { createIBLShaderChunk } = await import("../../packages/engine/core/src/render/ibl-bind-group");
  const chunk = createIBLShaderChunk(2, true);

  assert(chunk.includes("@group(2) @binding(0)"), "IBL chunk: should have irradianceMap at group 2 binding 0");
  assert(chunk.includes("@group(2) @binding(1)"), "IBL chunk: should have prefilterMap at group 2 binding 1");
  assert(chunk.includes("@group(2) @binding(2)"), "IBL chunk: should have brdfLUT at group 2 binding 2");
  assert(chunk.includes("@group(2) @binding(3)"), "IBL chunk: should have irradianceSampler at group 2 binding 3");
  assert(chunk.includes("@group(2) @binding(4)"), "IBL chunk: should have prefilterSampler at group 2 binding 4");
  assert(chunk.includes("@group(2) @binding(5)"), "IBL chunk: should have brdfSampler at group 2 binding 5");
  assert(chunk.includes("@group(2) @binding(6)"), "IBL chunk: should have iblUniforms at group 2 binding 6");

  assert(chunk.includes("var irradianceMap: texture_cube<f32>"), "IBL chunk: irradianceMap should be texture_cube");
  assert(chunk.includes("var prefilterMap: texture_cube<f32>"), "IBL chunk: prefilterMap should be texture_cube");
  assert(chunk.includes("var brdfLUT: texture_2d<f32>"), "IBL chunk: brdfLUT should be texture_2d");
  assert(chunk.includes("var<uniform> iblUniforms: IBLUniforms"), "IBL chunk: should have IBLUniforms uniform");

  assert(chunk.includes("fn getIBLDiffuse"), "IBL chunk: should declare getIBLDiffuse function");
  assert(chunk.includes("fn getIBLSpecular"), "IBL chunk: should declare getIBLSpecular function");
  assert(chunk.includes("textureSample(irradianceMap"), "IBL chunk: getIBLDiffuse should sample irradianceMap");
  assert(chunk.includes("textureSampleLevel(prefilterMap"), "IBL chunk: getIBLSpecular should sample prefilterMap with lod");
  assert(chunk.includes("textureSample(brdfLUT"), "IBL chunk: getIBLSpecular should sample brdfLUT");

  assert(chunk.includes("struct IBLUniforms"), "IBL chunk: should declare IBLUniforms struct");
  assert(chunk.includes("maxMipLevel: f32"), "IBL chunk: IBLUniforms should have maxMipLevel field");

  console.log("✓ Shader chunk with LUT: 7 bindings, correct types, functions present");
}

async function testShaderChunkWithoutLUT() {
  const { createIBLShaderChunk } = await import("../../packages/engine/core/src/render/ibl-bind-group");
  const chunk = createIBLShaderChunk(1, false);

  assert(chunk.includes("@group(1) @binding(0)"), "IBL chunk (no LUT): should have irradianceMap at group 1 binding 0");
  assert(chunk.includes("@group(1) @binding(1)"), "IBL chunk (no LUT): should have prefilterMap at group 1 binding 1");
  assert(chunk.includes("@group(1) @binding(2)"), "IBL chunk (no LUT): should have irradianceSampler at group 1 binding 2");
  assert(chunk.includes("@group(1) @binding(3)"), "IBL chunk (no LUT): should have prefilterSampler at group 1 binding 3");
  assert(chunk.includes("@group(1) @binding(4)"), "IBL chunk (no LUT): should have iblUniforms at group 1 binding 4");

  assert(!chunk.includes("@binding(5)"), "IBL chunk (no LUT): should not have binding 5");
  assert(!chunk.includes("@binding(6)"), "IBL chunk (no LUT): should not have binding 6");
  assert(!chunk.includes("brdfLUT"), "IBL chunk (no LUT): should not reference brdfLUT");
  assert(!chunk.includes("brdfSampler"), "IBL chunk (no LUT): should not reference brdfSampler");

  assert(chunk.includes("fn getIBLDiffuse"), "IBL chunk (no LUT): should still declare getIBLDiffuse");
  assert(chunk.includes("fn getIBLSpecular"), "IBL chunk (no LUT): should still declare getIBLSpecular");
  assert(!chunk.includes("textureSample(brdfLUT"), "IBL chunk (no LUT): getIBLSpecular should not sample brdfLUT");

  console.log("✓ Shader chunk without LUT: 5 bindings, no LUT references, functions present");
}

async function testShaderChunkDifferentGroups() {
  const { createIBLShaderChunk } = await import("../../packages/engine/core/src/render/ibl-bind-group");

  [0, 1, 2, 3, 4].forEach((g) => {
    const chunk = createIBLShaderChunk(g, true);
    assert(chunk.includes(`@group(${g}) @binding(0)`), `IBL chunk group ${g}: should have @group(${g})`);
    assert(!chunk.includes(`@group(${g + 1})`), `IBL chunk group ${g}: should not reference group ${g + 1}`);
  });

  console.log("✓ Shader chunk groups: all group indices 0-4 produce correct @group(N) annotations");
}

async function testIBLShaderChunkConstant() {
  const { IBL_SHADER_CHUNK, createIBLShaderChunk } = await import("../../packages/engine/core/src/render/ibl-bind-group");
  const expected = createIBLShaderChunk(2, true);
  assert(IBL_SHADER_CHUNK === expected, "IBL_SHADER_CHUNK constant should equal createIBLShaderChunk(2, true)");
  assert(IBL_SHADER_CHUNK.includes("@group(2)"), "IBL_SHADER_CHUNK should use group 2");

  console.log("✓ IBL_SHADER_CHUNK constant: matches createIBLShaderChunk(2, true)");
}

// ─── Deferred Lighting Integration Tests ───────────────────────────────────

async function testDeferredLightingShader() {
  const module = await import("../../packages/engine/core/src/render/passes/deferred-lighting");
  assert(typeof module.DeferredLightingPass === "function", "DeferredLightingPass: should be a class");

  console.log("✓ Deferred lighting: DeferredLightingPass exported correctly");
}

// ─── IBLSystem Options Tests ───────────────────────────────────────────────

async function testIBLSystemOptions() {
  const { IBLSystem } = await import("../../packages/engine/core/src/render/ibl");
  assert(typeof IBLSystem === "function", "IBLSystem: should be a class");

  console.log("✓ IBLSystem: exported correctly, is a class");
}

// ─── CubemapCapturePass Tests ──────────────────────────────────────────────

async function testCubemapCapturePass() {
  const { CubemapCapturePass } = await import("../../packages/engine/core/src/render/passes/cubemap-capture");
  assert(typeof CubemapCapturePass === "function", "CubemapCapturePass: should be a class");

  console.log("✓ CubemapCapturePass: exported correctly, is a class");
}

// ─── Core Index Export Tests ───────────────────────────────────────────────

async function testCoreExports() {
  const coreModule = await import("../../packages/engine/core/src/index");

  assert(typeof coreModule.createIBLShaderChunk === "function", "Core index: should export createIBLShaderChunk");
  assert(typeof coreModule.IBL_SHADER_CHUNK === "string", "Core index: should export IBL_SHADER_CHUNK");
  assert(typeof coreModule.IBLBindGroup === "function", "Core index: should export IBLBindGroup");
  assert(typeof coreModule.IBLSystem === "function", "Core index: should export IBLSystem");
  assert(typeof coreModule.CubemapCapturePass === "function", "Core index: should export CubemapCapturePass");
  assert(typeof coreModule.DeferredLightingPass === "function", "Core index: should export DeferredLightingPass");

  console.log("✓ Core exports: createIBLShaderChunk, IBL_SHADER_CHUNK, IBLBindGroup, IBLSystem, CubemapCapturePass, DeferredLightingPass");
}

// ─── WGSL Validity Tests ───────────────────────────────────────────────────

async function testWGSLValidity() {
  const { createIBLShaderChunk } = await import("../../packages/engine/core/src/render/ibl-bind-group");

  const chunk = createIBLShaderChunk(2, true);

  assert(chunk.includes("texture_cube<f32>"), "WGSL: should use texture_cube<f32> for cubemaps");
  assert(chunk.includes("texture_2d<f32>"), "WGSL: should use texture_2d<f32> for BRDF LUT");
  assert(chunk.includes("sampler"), "WGSL: should declare samplers");
  assert(chunk.includes("textureSample("), "WGSL: should use textureSample for filtered sampling");
  assert(chunk.includes("textureSampleLevel("), "WGSL: should use textureSampleLevel for lod-controlled sampling");

  assert(chunk.includes("iblUniforms.maxMipLevel"), "WGSL: getIBLSpecular should reference iblUniforms.maxMipLevel for lod");
  assert(chunk.includes("roughness * iblUniforms.maxMipLevel"), "WGSL: lod should be roughness * maxMipLevel");

  const noLutChunk = createIBLShaderChunk(1, false);
  assert(noLutChunk.includes("textureSampleLevel(prefilterMap"), "WGSL (no LUT): should still use textureSampleLevel for prefilter");
  assert(!noLutChunk.includes("brdfLUT"), "WGSL (no LUT): should not reference brdfLUT");

  console.log("✓ WGSL validity: correct texture types, sampling functions, and lod calculation");
}

// ─── Helpers ────────────────────────────────────────────────────────────────

function assert(condition: boolean, message: string): void {
  if (!condition) throw new Error(`ASSERT FAILED: ${message}`);
}

// ─── Spec registration ─────────────────────────────────────────────────────

describe("IBL system integration", () => {
  it("generates a shader chunk with LUT", testShaderChunkWithLUT);
  it("generates a shader chunk without LUT", testShaderChunkWithoutLUT);
  it("generates correct binding groups", testShaderChunkDifferentGroups);
  it("keeps IBL_SHADER_CHUNK synchronized", testIBLShaderChunkConstant);
  it("exports DeferredLightingPass", testDeferredLightingShader);
  it("exports IBLSystem", testIBLSystemOptions);
  it("exports CubemapCapturePass", testCubemapCapturePass);
  it("exports the public core surface", testCoreExports);
  it("emits valid WGSL sampling structure", testWGSLValidity);
});
