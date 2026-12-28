// ============================================================================
// wgpu-ffi.ts — FFI bindings to the wgpu shim surface
//
// Loads libdowndraft_platform (native-rs/src/gpu/ — Rust `wgpu` crate) and
// exposes its functions as typed JS functions. The shim flattens wgpu's
// struct-based API into individual parameters for easy FFI binding.
//
// The shim handles async APIs (requestAdapter, requestDevice, bufferMapAsync)
// synchronously via instance.poll(Wait) until callbacks fire.
//
// Loading is LAZY: importing this module does not call dlopen. The shared
// library is opened on the first symbol access (e.g. installGPU()). This
// keeps `import` side-effect-free for tools, tests, and runtimes that never
// touch the GPU.
// ============================================================================

import { assertPlatformAbi } from "../ffi/abi";
import { dlopen, type CFunction, type ptr } from "../ffi/ffi-adapter";
import { resolvePlatformLibrary, resolveShimLibrary } from "../ffi/lib-paths";

// ── FFI symbol definitions ──
// Each entry maps a C function to a JS function with typed parameters.
// Canonical type strings (matching bun:ffi): i32, u32, i64, u64, f32, f64,
// ptr, cstring, usize.

const WGPU_SHIM_SPEC: Record<string, CFunction> = {
  // ── Instance / adapter / device ──
  wgpu_shim_create_instance: { args: [], returns: "ptr" },
  wgpu_shim_request_adapter: { args: ["ptr", "i32"], returns: "ptr" },
  // (adapter, limits u32 triples ptr, limit count, features u32 ptr, feature count)
  wgpu_shim_request_device: {
    args: ["ptr", "ptr", "u32", "ptr", "u32"],
    returns: "ptr",
  },
  wgpu_shim_device_get_queue: { args: ["ptr"], returns: "ptr" },
  wgpu_shim_process_events: { args: ["ptr"], returns: "void" },
  // (device, out_msg char*, out_msg_size) → WGPUDeviceLostReason (0 = alive)
  wgpu_shim_device_poll_lost: { args: ["ptr", "ptr", "i32"], returns: "u32" },

  // ── Buffer ──
  wgpu_shim_create_buffer: {
    args: ["ptr", "u64", "u32", "i32"],
    returns: "ptr",
  },
  wgpu_shim_queue_write_buffer: {
    args: ["ptr", "ptr", "u64", "ptr", "usize"],
    returns: "void",
  },
  // Returns WGPUBufferMapState: 3=Mapped on success.
  wgpu_shim_buffer_map_async: {
    args: ["ptr", "u32", "u64", "u64"],
    returns: "u32",
  },
  wgpu_shim_buffer_read_mapped: {
    args: ["ptr", "u64", "u64", "ptr", "i32"],
    returns: "i32",
  },
  wgpu_shim_buffer_write_mapped: {
    args: ["ptr", "u64", "ptr", "u64"],
    returns: "i32",
  },
  wgpu_shim_buffer_unmap: { args: ["ptr"], returns: "void" },

  // ── Shader ──
  wgpu_shim_create_shader_module: {
    args: ["ptr", "cstring"],
    returns: "ptr",
  },
  // Returns a static "[]" (wgpuShaderModuleGetCompilationInfo panics in this
  // wgpu-native build). Do NOT free the returned pointer.
  wgpu_shim_shader_get_compilation_info: {
    args: ["ptr"],
    returns: "cstring",
  },

  // ── Texture ──
  wgpu_shim_create_texture: {
    args: ["ptr", "u32", "u32", "u32", "u32", "u32", "u32", "u32", "u32", "u32", "ptr"],
    returns: "ptr",
  },
  wgpu_shim_texture_create_view: {
    args: ["ptr", "u32", "u32", "u32", "u32", "u32", "u32", "u32"],
    returns: "ptr",
  },
  // (queue, texture, data, dataSize, mip, ox, oy, oz, aspect,
  //  layoutOffset u64, bytesPerRow, rowsPerImage, w, h, d)
  wgpu_shim_queue_write_texture: {
    args: ["ptr", "ptr", "ptr", "usize", "u32", "u32", "u32", "u32", "u32", "u64", "u32", "u32", "u32", "u32", "u32"],
    returns: "void",
  },
  // (src, srcLen, srcRowBytes, dst, dstLen, dstRowBytes, copyRowBytes, height, flags) → i32
  // flags: bit0 = BGRA swap, bit1 = premultiply alpha. 0 = success.
  wgpu_shim_swizzle_image: {
    args: ["ptr", "usize", "u32", "ptr", "usize", "u32", "u32", "u32", "u32"],
    returns: "i32",
  },

  // ── Sampler ──
  wgpu_shim_create_sampler: {
    args: ["ptr", "u32", "u32", "u32", "u32", "u32", "u32", "f32", "f32", "u32", "u32"],
    returns: "ptr",
  },

  // ── Bind group ──
  // entries flat: 11 u32 per entry (incl. hasDynamicOffset + minBindingSize)
  wgpu_shim_create_bind_group_layout: {
    args: ["ptr", "u32", "ptr"],
    returns: "ptr",
  },
  wgpu_shim_create_pipeline_layout: {
    args: ["ptr", "u32", "ptr"],
    returns: "ptr",
  },
  wgpu_shim_create_bind_group: {
    args: ["ptr", "ptr", "u32", "ptr"],
    returns: "ptr",
  },

  // ── Command encoder ──
  wgpu_shim_create_command_encoder: { args: ["ptr"], returns: "ptr" },
  wgpu_shim_command_encoder_finish: { args: ["ptr"], returns: "ptr" },
  // (encoder, device, errTypeOut u32*, outMsg, outMsgSize) → cmd handle
  wgpu_shim_command_encoder_finish_checked: {
    args: ["ptr", "ptr", "ptr", "ptr", "i32"],
    returns: "ptr",
  },
  wgpu_shim_queue_submit: {
    args: ["ptr", "ptr", "u32"],
    returns: "void",
  },

  // ── Render pass ──
  wgpu_shim_begin_render_pass: {
    args: ["ptr", "u32", "ptr", "ptr", "ptr", "ptr"],
    returns: "ptr",
  },
  wgpu_shim_render_pass_set_pipeline: {
    args: ["ptr", "ptr"],
    returns: "void",
  },
  // (pass, groupIndex, bindGroup, dynamicOffsets u32* | NULL, count)
  wgpu_shim_render_pass_set_bind_group: {
    args: ["ptr", "u32", "ptr", "ptr", "u32"],
    returns: "void",
  },
  wgpu_shim_render_pass_set_vertex_buffer: {
    args: ["ptr", "u32", "ptr", "u64", "u64"],
    returns: "void",
  },
  wgpu_shim_render_pass_set_index_buffer: {
    args: ["ptr", "ptr", "u32", "u64", "u64"],
    returns: "void",
  },
  wgpu_shim_render_pass_draw: {
    args: ["ptr", "u32", "u32", "u32", "u32"],
    returns: "void",
  },
  wgpu_shim_render_pass_draw_indexed: {
    args: ["ptr", "u32", "u32", "u32", "i32", "u32"],
    returns: "void",
  },
  wgpu_shim_render_pass_end: { args: ["ptr"], returns: "void" },
  // (pass, stream u32*, wordCount) → i32 — replays a recorded op stream
  wgpu_shim_render_pass_replay: { args: ["ptr", "ptr", "u32"], returns: "i32" },
  wgpu_shim_compute_pass_replay: { args: ["ptr", "ptr", "u32"], returns: "i32" },
  wgpu_shim_render_pass_write_timestamp: { args: ["ptr", "ptr", "u32"], returns: "void" },
  wgpu_shim_compute_pass_write_timestamp: { args: ["ptr", "ptr", "u32"], returns: "void" },
  wgpu_shim_render_pass_set_scissor_rect: {
    args: ["ptr", "u32", "u32", "u32", "u32"],
    returns: "void",
  },
  wgpu_shim_render_pass_set_viewport: {
    args: ["ptr", "f32", "f32", "f32", "f32", "f32", "f32"],
    returns: "void",
  },

  // ── Render pipeline ──
  wgpu_shim_create_render_pipeline: {
    args: [
      "ptr",           // device
      "ptr",           // vertex shader
      "cstring",       // vertex entry
      "ptr",           // fragment shader
      "cstring",       // fragment entry
      "u32",           // color target count
      "ptr",           // color target data (flat array, 9 u32 per target)
      "ptr",           // depth-stencil data (flat array, 16 u32, or NULL)
      "u32",           // topology
      "u32",           // strip index format
      "u32",           // sample count
      "ptr",           // layout
      "u32",           // cull mode
      "u32",           // front face
      "u32",           // vertex buffer count
      "ptr",           // vertex buffer data (flat array)
    ],
    returns: "ptr",
  },

  // ── Compute pipeline ──
  wgpu_shim_create_compute_pipeline: {
    args: ["ptr", "ptr", "cstring", "ptr"],
    returns: "ptr",
  },

  // ── Compute pass ──
  wgpu_shim_begin_compute_pass: { args: ["ptr", "ptr"], returns: "ptr" },
  wgpu_shim_compute_pass_set_pipeline: {
    args: ["ptr", "ptr"],
    returns: "void",
  },
  wgpu_shim_compute_pass_set_bind_group: {
    args: ["ptr", "u32", "ptr", "ptr", "u32"],
    returns: "void",
  },
  wgpu_shim_compute_pass_dispatch: {
    args: ["ptr", "u32", "u32", "u32"],
    returns: "void",
  },
  wgpu_shim_compute_pass_end: { args: ["ptr"], returns: "void" },

  // ── Copy ──
  wgpu_shim_copy_buffer_to_buffer: {
    args: ["ptr", "ptr", "u64", "ptr", "u64", "u64"],
    returns: "void",
  },
  // (encoder, srcTex, srcMip, sox, soy, soz, sAspect,
  //  dstBuf, dstOffset u64, dstBpr, dstRpi, w, h, d)
  wgpu_shim_copy_texture_to_buffer: {
    args: ["ptr", "ptr", "u32", "u32", "u32", "u32", "u32", "ptr", "u64", "u32", "u32", "u32", "u32", "u32"],
    returns: "void",
  },

  // ── Query sets ──
  wgpu_shim_create_query_set: { args: ["ptr", "u32", "u32"], returns: "ptr" },
  wgpu_shim_destroy_query_set: { args: ["ptr"], returns: "void" },

  // Timestamp + query resolve (command encoder level)
  wgpu_shim_command_encoder_write_timestamp: { args: ["ptr", "ptr", "u32"], returns: "void" },
  wgpu_shim_resolve_query_set: { args: ["ptr", "ptr", "u32", "u32", "ptr", "u64"], returns: "void" },

  // Indirect draws
  wgpu_shim_render_pass_draw_indirect: { args: ["ptr", "ptr", "u64"], returns: "void" },
  wgpu_shim_render_pass_draw_indexed_indirect: { args: ["ptr", "ptr", "u64"], returns: "void" },
  wgpu_shim_compute_pass_dispatch_indirect: { args: ["ptr", "ptr", "u64"], returns: "void" },

  // Clear buffer
  wgpu_shim_command_encoder_clear_buffer: { args: ["ptr", "ptr", "u64", "u64"], returns: "void" },

  // Blend constant + stencil reference
  wgpu_shim_render_pass_set_blend_constant: { args: ["ptr", "f32", "f32", "f32", "f32"], returns: "void" },
  wgpu_shim_render_pass_set_stencil_reference: { args: ["ptr", "u32"], returns: "void" },

  // Occlusion queries
  wgpu_shim_render_pass_begin_occlusion_query: { args: ["ptr", "u32"], returns: "void" },
  wgpu_shim_render_pass_end_occlusion_query: { args: ["ptr"], returns: "void" },

  // Copy buffer-to-texture and texture-to-texture
  wgpu_shim_copy_buffer_to_texture: {
    args: ["ptr", "ptr", "u64", "u32", "u32", "ptr", "u32", "u32", "u32", "u32", "u32", "u32", "u32", "u32"],
    returns: "void",
  },
  wgpu_shim_copy_texture_to_texture: {
    args: ["ptr", "ptr", "u32", "u32", "u32", "u32", "u32", "ptr", "u32", "u32", "u32", "u32", "u32", "u32", "u32", "u32"],
    returns: "void",
  },

  // Debug groups and markers
  wgpu_shim_render_pass_push_debug_group: { args: ["ptr", "cstring"], returns: "void" },
  wgpu_shim_render_pass_pop_debug_group: { args: ["ptr"], returns: "void" },
  wgpu_shim_render_pass_insert_debug_marker: { args: ["ptr", "cstring"], returns: "void" },
  wgpu_shim_compute_pass_push_debug_group: { args: ["ptr", "cstring"], returns: "void" },
  wgpu_shim_compute_pass_pop_debug_group: { args: ["ptr"], returns: "void" },
  wgpu_shim_compute_pass_insert_debug_marker: { args: ["ptr", "cstring"], returns: "void" },
  wgpu_shim_command_encoder_push_debug_group: { args: ["ptr", "cstring"], returns: "void" },
  wgpu_shim_command_encoder_pop_debug_group: { args: ["ptr"], returns: "void" },
  wgpu_shim_command_encoder_insert_debug_marker: { args: ["ptr", "cstring"], returns: "void" },

  // Error scopes
  wgpu_shim_device_push_error_scope: { args: ["ptr", "u32"], returns: "void" },
  wgpu_shim_device_pop_error_scope: { args: ["ptr", "ptr", "i32"], returns: "u32" },

  // Adapter/device limits and features
  wgpu_shim_adapter_get_limits: { args: ["ptr", "ptr"], returns: "i32" },
  wgpu_shim_device_get_limits: { args: ["ptr", "ptr"], returns: "i32" },
  wgpu_shim_adapter_get_features: { args: ["ptr", "ptr", "u32"], returns: "u32" },
  wgpu_shim_adapter_get_info: { args: ["ptr", "ptr", "i32"], returns: "i32" },
  wgpu_shim_device_get_features: { args: ["ptr", "ptr", "u32"], returns: "u32" },

  // Queue onSubmittedWorkDone
  wgpu_shim_queue_on_submitted_work_done: { args: ["ptr"], returns: "void" },

  // ── Surface ──
  wgpu_shim_surface_configure: {
    args: ["ptr", "ptr", "u32", "u32", "u32", "u32", "u32"],
    returns: "void",
  },
  wgpu_shim_surface_get_current_texture: {
    args: ["ptr", "ptr"],
    returns: "i32",
  },
  wgpu_shim_surface_present: { args: ["ptr"], returns: "void" },
  wgpu_shim_surface_unconfigure: { args: ["ptr"], returns: "void" },
  wgpu_shim_get_preferred_format: { args: [], returns: "u32" },
  wgpu_shim_surface_pick_format: {
    args: ["ptr", "ptr", "ptr", "usize"],
    returns: "u32",
  },

  // ── Release ──
  wgpu_shim_release_buffer: { args: ["ptr"], returns: "void" },
  wgpu_shim_release_texture: { args: ["ptr"], returns: "void" },
  wgpu_shim_release_texture_view: { args: ["ptr"], returns: "void" },
  wgpu_shim_release_sampler: { args: ["ptr"], returns: "void" },
  wgpu_shim_release_bind_group: { args: ["ptr"], returns: "void" },
  wgpu_shim_release_bind_group_layout: { args: ["ptr"], returns: "void" },
  wgpu_shim_release_pipeline_layout: { args: ["ptr"], returns: "void" },
  wgpu_shim_release_render_pipeline: { args: ["ptr"], returns: "void" },
  wgpu_shim_release_compute_pipeline: { args: ["ptr"], returns: "void" },
  wgpu_shim_release_shader_module: { args: ["ptr"], returns: "void" },
  wgpu_shim_release_command_buffer: { args: ["ptr"], returns: "void" },
  wgpu_shim_release_command_encoder: { args: ["ptr"], returns: "void" },
  wgpu_shim_release_device: { args: ["ptr"], returns: "void" },
  wgpu_shim_release_adapter: { args: ["ptr"], returns: "void" },
  wgpu_shim_release_instance: { args: ["ptr"], returns: "void" },
  wgpu_shim_release_surface: { args: ["ptr"], returns: "void" },
  wgpu_shim_release_query_set: { args: ["ptr"], returns: "void" },
  wgpu_shim_release_render_pass: { args: ["ptr"], returns: "void" },
  wgpu_shim_release_compute_pass: { args: ["ptr"], returns: "void" },
  wgpu_shim_release_queue: { args: ["ptr"], returns: "void" },
};

// ── Async request symbols ──
// Optional additions: adapter/device request entry points that run the
// bounded GPU wait on a detached Rust thread and expose token-based
// poll/take, so requestAdapter()/requestDevice() can yield the JS thread
// instead of spinning inside FFI (which blocks module load, the event pump,
// and the boot splash for the full GPU-wait stretch).
//
// These live in a SEPARATE spec + dlopen so a platform lib that predates
// them fails only this load — the sync path still works via WGPU_SHIM_SPEC.

const WGPU_ASYNC_SPEC: Record<string, CFunction> = {
  wgpu_shim_request_adapter_async: { args: ["ptr", "i32"], returns: "u64" },
  wgpu_shim_request_device_async: {
    args: ["ptr", "ptr", "u32", "ptr", "u32"],
    returns: "u64",
  },
  // 0 = pending, 1 = complete (take), -1 = unknown token.
  wgpu_shim_async_poll: { args: ["u64"], returns: "i32" },
  // Consumes the token; returns the handle or null on failure.
  wgpu_shim_async_take: { args: ["u64"], returns: "ptr" },
  // Pipeline creation off the JS thread — same flat args as the sync
  // variants (all consumed on the calling thread), token back.
  wgpu_shim_create_render_pipeline_async: {
    args: [
      "ptr", "ptr", "cstring", "ptr", "cstring",
      "u32", "ptr", "ptr",
      "u32", "u32", "u32", "ptr", "u32", "u32",
      "u32", "ptr",
    ],
    returns: "u64",
  },
  wgpu_shim_create_compute_pipeline_async: {
    args: ["ptr", "ptr", "cstring", "ptr"],
    returns: "u64",
  },
  // Persistent pipeline cache (wgpu-native; requires the "pipeline-cache"
  // device feature). init attaches it to the device; the cache is consulted
  // by every pipeline create from then on, sync and async.
  wgpu_shim_pipeline_cache_init: { args: ["ptr", "ptr", "u64"], returns: "i32" },
  wgpu_shim_pipeline_cache_data_size: { args: ["ptr"], returns: "u64" },
  wgpu_shim_pipeline_cache_data: { args: ["ptr", "ptr", "u64"], returns: "u64" },
};

// ── Extended request symbols ──
// Optional additions: per-request variants that take explicit flags the
// env-var-only originals can't express (process.env mutation at runtime
// doesn't reach the lib's environ — the Rust env check is a spawn-time
// control only):
//   wgpu_shim_create_instance_ex      — backend selector (vulkan/gl/…)
//   wgpu_shim_request_adapter_ex      — per-request force_fallback flag for
//                                       the software-adapter retry path
//   wgpu_shim_request_adapter_async_ex
//   wgpu_shim_set_icd_allowlist       — pins the next instance's ICD set to
//                                       named ICDs (sticky-vendor narrowing;
//                                       see gpu/icd-sticky.ts)
// Same dlopen-optional pattern as WGPU_ASYNC_SPEC: a lib that predates them
// fails only this load.
const WGPU_EX_SPEC: Record<string, CFunction> = {
  wgpu_shim_create_instance_ex: { args: ["i32"], returns: "ptr" },
  wgpu_shim_request_adapter_ex: { args: ["ptr", "i32", "i32"], returns: "ptr" },
  wgpu_shim_request_adapter_async_ex: { args: ["ptr", "i32", "i32"], returns: "u64" },
  wgpu_shim_set_icd_allowlist: { args: ["ptr", "usize"], returns: "void" },
};

export interface WgpuExSymbols {
  wgpu_shim_create_instance_ex: (backendId: number) => ptr;
  wgpu_shim_request_adapter_ex: (instance: ptr, powerPreference: number, forceFallback: number) => ptr;
  wgpu_shim_request_adapter_async_ex: (instance: ptr, powerPreference: number, forceFallback: number) => number | bigint;
  wgpu_shim_set_icd_allowlist: (list: ptr, len: number) => void;
}

// ── Device memory-hints override ──
// Optional process-wide allocator override applied to subsequently created
// devices. This is the runtime transport for gpu.memoryHints in
// downdraft.config.json — unlike spawn-time env vars, JS process.env writes
// do not reliably reach the native library's environ after boot. Kept as a
// separate optional group so older platform libs only lose this config path.
const WGPU_MEMORY_HINTS_SPEC: Record<string, CFunction> = {
  // -1 = clear to env/default, 0 = MemoryUsage, 1 = Performance.
  wgpu_shim_set_memory_hints: { args: ["i32"], returns: "void" },
};

export interface WgpuMemoryHintsSymbols {
  wgpu_shim_set_memory_hints: (mode: number) => void;
}

// ── Surface-aware adapter request symbols ──
// Optional additions. These pass the window surface into wgpu's compatibility
// filter and let the native side apply the Linux/Wayland output-GPU override
// rules (hybrid graphics: the compositor may be unable to import dmabufs
// from the adapter a power-preference sort would otherwise pick). Kept in a
// separate optional group so a lib that predates
// them loses only this refinement — the extended instance/fallback symbols
// above remain available.
const WGPU_SURFACE_ADAPTER_SPEC: Record<string, CFunction> = {
  wgpu_shim_request_adapter_for_surface: { args: ["ptr", "ptr", "i32", "i32"], returns: "ptr" },
  wgpu_shim_request_adapter_for_surface_async: { args: ["ptr", "ptr", "i32", "i32"], returns: "u64" },
};

export interface WgpuSurfaceAdapterSymbols {
  wgpu_shim_request_adapter_for_surface: (
    instance: ptr,
    surface: ptr,
    powerPreference: number,
    forceFallback: number,
  ) => ptr;
  wgpu_shim_request_adapter_for_surface_async: (
    instance: ptr,
    surface: ptr,
    powerPreference: number,
    forceFallback: number,
  ) => number | bigint;
}

// ── Vello scene-render symbols ──
// wgpu_shim_vello_render imports a vello_encoding::Encoding produced by
// libdowndraft_blitz_osr (dd_osr_frame_vello) and shades it into a texture
// on the shared device — the html-ui GPU-direct raster path. The separate
// fingerprint export is mandatory: first-generation platform builds exposed
// vello_render without it and used only the outer Encoding size/alignment as
// their handshake, which could pass with incompatible nested repr(Rust)
// layouts and segfault while cloning glyph-run font Arcs. Binding both
// symbols in one optional group makes that stale pairing fail closed to
// the CPU raster + writeTexture path.
const WGPU_VELLO_SPEC: Record<string, CFunction> = {
  // (device, texture, encPtr, encAbi u64, width u32, height u32, baseRgba u32) → i32
  //   0 ok · -1 bad handles · -2 ABI/arg mismatch (disable GPU raster) ·
  //  -3 renderer init failed · -4 render failed
  wgpu_shim_vello_render: {
    args: ["ptr", "ptr", "ptr", "u64", "u32", "u32", "u32"],
    returns: "i32",
  },
  wgpu_shim_vello_encoding_abi: { args: [], returns: "u64" },
};

export interface WgpuVelloSymbols {
  wgpu_shim_vello_render: (
    device: ptr,
    texture: ptr,
    enc: ptr,
    encAbi: number | bigint,
    width: number,
    height: number,
    baseRgba: number,
  ) => number;
  wgpu_shim_vello_encoding_abi: () => number | bigint;
}

// ── Owning texture-alias symbol ──
// GPU resources handed to another thread must be independently owned aliases,
// not borrows of the creator's boxed handle. This optional export is separate
// from the core spec so a stale platform library fails closed (GPU-direct
// upload disabled) rather than throwing while the required symbols bind.
const WGPU_TEXTURE_CLONE_SPEC: Record<string, CFunction> = {
  // (texture) → owning clone handle, or null
  wgpu_shim_clone_texture: { args: ["ptr"], returns: "ptr" },
};

export interface WgpuTextureCloneSymbols {
  wgpu_shim_clone_texture: (texture: ptr) => ptr;
}

export interface WgpuAsyncSymbols {
  wgpu_shim_request_adapter_async: (instance: ptr, powerPreference: number) => number | bigint;
  wgpu_shim_request_device_async: (
    adapter: ptr,
    limits: ptr,
    limitCount: number,
    features: ptr,
    featureCount: number,
  ) => number | bigint;
  wgpu_shim_async_poll: (token: number | bigint) => number;
  wgpu_shim_async_take: (token: number | bigint) => ptr;
  wgpu_shim_create_render_pipeline_async: (
    device: ptr,
    vertexShader: ptr,
    vertexEntry: string,
    fragmentShader: ptr,
    fragmentEntry: string,
    colorTargetCount: number,
    colorTargets: ptr,
    depthStencil: ptr,
    topology: number,
    stripIndexFormat: number,
    sampleCount: number,
    layout: ptr,
    cullMode: number,
    frontFace: number,
    vertexBufferCount: number,
    vertexBufferData: ptr,
  ) => number | bigint;
  wgpu_shim_create_compute_pipeline_async: (
    device: ptr,
    shader: ptr,
    entryPoint: string,
    layout: ptr,
  ) => number | bigint;
  wgpu_shim_pipeline_cache_init: (device: ptr, data: ptr, dataLen: number | bigint) => number;
  wgpu_shim_pipeline_cache_data_size: (device: ptr) => number | bigint;
  wgpu_shim_pipeline_cache_data: (device: ptr, out: ptr, cap: number | bigint) => number | bigint;
}

// ── Lazy library handle ──

let _wgpu: WgpuShimSymbols | null = null;
let _wgpuAsync: WgpuAsyncSymbols | null | undefined;
let _wgpuEx: WgpuExSymbols | null | undefined;
let _wgpuMemoryHints: WgpuMemoryHintsSymbols | null | undefined;
let _wgpuSurfaceAdapter: WgpuSurfaceAdapterSymbols | null | undefined;
let _wgpuVello: WgpuVelloSymbols | null | undefined;
let _wgpuTextureClone: WgpuTextureCloneSymbols | null | undefined;

function wgpuShimPath(): string {
  if (process.env.WGPU_SHIM_PATH) {
    return resolveShimLibrary("wgpu_shim", "WGPU_SHIM_PATH");
  }
  const libPath = resolvePlatformLibrary();
  assertPlatformAbi(libPath);
  return libPath;
}

function loadWgpu(): WgpuShimSymbols {
  if (_wgpu) return _wgpu;
  // Resolution order: explicit WGPU_SHIM_PATH override → unified Rust
  // platform lib (downdraft_platform, wgpu crate).
  const { symbols } = dlopen(wgpuShimPath(), WGPU_SHIM_SPEC);
  _wgpu = symbols as unknown as WgpuShimSymbols;
  return _wgpu;
}

/**
 * The optional async request symbols, or null when the resolved platform
 * library predates them (second dlopen of the same .so — cheap, refcounts).
 */
export function loadWgpuAsync(): WgpuAsyncSymbols | null {
  if (_wgpuAsync !== undefined) return _wgpuAsync;
  try {
    const { symbols } = dlopen(wgpuShimPath(), WGPU_ASYNC_SPEC);
    _wgpuAsync = symbols as unknown as WgpuAsyncSymbols;
  } catch {
    _wgpuAsync = null;
  }
  return _wgpuAsync;
}

/**
 * The optional extended-request symbols (per-request force_fallback +
 * backend-selected instance creation), or null when the resolved platform
 * library predates them.
 */
export function loadWgpuEx(): WgpuExSymbols | null {
  if (_wgpuEx !== undefined) return _wgpuEx;
  try {
    const { symbols } = dlopen(wgpuShimPath(), WGPU_EX_SPEC);
    _wgpuEx = symbols as unknown as WgpuExSymbols;
  } catch {
    _wgpuEx = null;
  }
  return _wgpuEx;
}

/**
 * The optional memory-hints override, or null when the resolved platform
 * library predates it.
 */
export function loadWgpuMemoryHints(): WgpuMemoryHintsSymbols | null {
  if (_wgpuMemoryHints !== undefined) return _wgpuMemoryHints;
  try {
    const { symbols } = dlopen(wgpuShimPath(), WGPU_MEMORY_HINTS_SPEC);
    _wgpuMemoryHints = symbols as unknown as WgpuMemoryHintsSymbols;
  } catch {
    _wgpuMemoryHints = null;
  }
  return _wgpuMemoryHints;
}

/**
 * The optional surface-aware adapter-request symbols, or null when the
 * resolved platform library predates them.
 */
export function loadWgpuSurfaceAdapter(): WgpuSurfaceAdapterSymbols | null {
  if (_wgpuSurfaceAdapter !== undefined) return _wgpuSurfaceAdapter;
  try {
    const { symbols } = dlopen(wgpuShimPath(), WGPU_SURFACE_ADAPTER_SPEC);
    _wgpuSurfaceAdapter = symbols as unknown as WgpuSurfaceAdapterSymbols;
  } catch {
    _wgpuSurfaceAdapter = null;
  }
  return _wgpuSurfaceAdapter;
}

/**
 * The optional vello scene-render symbol, or null when the resolved
 * platform library predates the fingerprinted vello handoff (or the env
 * opts out via DOWNDRAFT_NO_UI_VELLO=1).
 */
export function loadWgpuVello(): WgpuVelloSymbols | null {
  if (_wgpuVello !== undefined) return _wgpuVello;
  if (process.env.DOWNDRAFT_NO_UI_VELLO === "1") return null;
  try {
    const { symbols } = dlopen(wgpuShimPath(), WGPU_VELLO_SPEC);
    _wgpuVello = symbols as unknown as WgpuVelloSymbols;
  } catch {
    _wgpuVello = null;
  }
  return _wgpuVello;
}

/**
 * The optional owning texture-clone symbol, or null when the resolved
 * platform library predates it. GPU-direct consumers must treat that as
 * unavailable — borrowing the owner's raw texture handle across threads is
 * not a safe fallback.
 */
export function loadWgpuTextureClone(): WgpuTextureCloneSymbols | null {
  if (_wgpuTextureClone !== undefined) return _wgpuTextureClone;
  try {
    const { symbols } = dlopen(wgpuShimPath(), WGPU_TEXTURE_CLONE_SPEC);
    _wgpuTextureClone = symbols as unknown as WgpuTextureCloneSymbols;
  } catch {
    _wgpuTextureClone = null;
  }
  return _wgpuTextureClone;
}

/**
 * The wgpu shim symbols. Accessing any property lazily dlopen()s the shared
 * library on first use. This module is safe to import in environments where
 * the library is absent — the error surfaces only when a symbol is called.
 *
 * Each symbol is a self-replacing getter: the first access resolves the
 * function and redefines the property as a plain value, so the hot path
 * (every encoder op crosses FFI) pays a direct property read instead of a
 * Proxy trap + loadWgpu() check per call.
 */
export const wgpu: WgpuShimSymbols = (() => {
  const target: Record<string, unknown> = {};
  for (const name of Object.keys(WGPU_SHIM_SPEC)) {
    Object.defineProperty(target, name, {
      configurable: true,
      enumerable: true,
      get() {
        const fn = (loadWgpu() as any)[name];
        if (fn === undefined) {
          throw new Error(`wgpu shim has no symbol "${name}"`);
        }
        Object.defineProperty(target, name, { value: fn, enumerable: true });
        return fn;
      },
    });
  }
  return target as unknown as WgpuShimSymbols;
})();

// ── Typed interface for the FFI symbols ──

export interface WgpuShimSymbols {
  wgpu_shim_create_instance: () => ptr;
  wgpu_shim_request_adapter: (instance: ptr, powerPreference: number) => ptr;
  wgpu_shim_request_device: (
    adapter: ptr,
    limits: ptr,
    limitCount: number,
    features: ptr,
    featureCount: number,
  ) => ptr;
  wgpu_shim_device_get_queue: (device: ptr) => ptr;
  wgpu_shim_process_events: (instance: ptr) => void;
  wgpu_shim_device_poll_lost: (device: ptr, outMsg: ptr, outMsgSize: number) => number;

  wgpu_shim_create_buffer: (
    device: ptr,
    size: bigint,
    usage: number,
    mappedAtCreation: number,
  ) => ptr;
  wgpu_shim_queue_write_buffer: (
    queue: ptr,
    buffer: ptr,
    offset: bigint,
    data: ptr,
    size: bigint,
  ) => void;
  wgpu_shim_buffer_map_async: (
    buffer: ptr,
    mode: number,
    offset: bigint,
    size: bigint,
  ) => number;
  wgpu_shim_buffer_read_mapped: (
    buffer: ptr,
    offset: bigint,
    size: bigint,
    outData: ptr,
    outSize: number,
  ) => number;
  wgpu_shim_buffer_write_mapped: (
    buffer: ptr,
    offset: bigint,
    data: ptr,
    size: bigint,
  ) => number;
  wgpu_shim_buffer_unmap: (buffer: ptr) => void;

  wgpu_shim_create_shader_module: (device: ptr, wgslCode: string) => ptr;
  wgpu_shim_shader_get_compilation_info: (shader: ptr) => string;

  wgpu_shim_create_texture: (
    device: ptr,
    width: number,
    height: number,
    depthOrArrayLayers: number,
    mipLevelCount: number,
    sampleCount: number,
    dimension: number,
    format: number,
    usage: number,
    viewFormatCount: number,
    viewFormats: ptr,
  ) => ptr;
  wgpu_shim_texture_create_view: (
    texture: ptr,
    format: number,
    dimension: number,
    aspect: number,
    baseMipLevel: number,
    mipLevelCount: number,
    baseArrayLayer: number,
    arrayLayerCount: number,
  ) => ptr;
  wgpu_shim_queue_write_texture: (
    queue: ptr,
    texture: ptr,
    data: ptr,
    dataSize: bigint,
    mipLevel: number,
    originX: number,
    originY: number,
    originZ: number,
    aspect: number,
    layoutOffset: bigint,
    bytesPerRow: number,
    rowsPerImage: number,
    width: number,
    height: number,
    depth: number,
  ) => void;
  wgpu_shim_swizzle_image: (
    src: ptr,
    srcLen: bigint,
    srcRowBytes: number,
    dst: ptr,
    dstLen: bigint,
    dstRowBytes: number,
    copyRowBytes: number,
    height: number,
    flags: number,
  ) => number;

  wgpu_shim_create_sampler: (
    device: ptr,
    magFilter: number,
    minFilter: number,
    mipmapFilter: number,
    addressModeU: number,
    addressModeV: number,
    addressModeW: number,
    lodMinClamp: number,
    lodMaxClamp: number,
    compare: number,
    maxAnisotropy: number,
  ) => ptr;

  wgpu_shim_create_bind_group_layout: (
    device: ptr,
    entryCount: number,
    entriesFlat: ptr,
  ) => ptr;
  wgpu_shim_create_pipeline_layout: (
    device: ptr,
    layoutCount: number,
    layouts: ptr,
  ) => ptr;
  wgpu_shim_create_bind_group: (
    device: ptr,
    layout: ptr,
    entryCount: number,
    entriesFlat: ptr,
  ) => ptr;

  wgpu_shim_create_command_encoder: (device: ptr) => ptr;
  wgpu_shim_command_encoder_finish: (encoder: ptr) => ptr;
  wgpu_shim_command_encoder_finish_checked: (
    encoder: ptr,
    device: ptr,
    errTypeOut: ptr,
    outMsg: ptr,
    outMsgSize: number,
  ) => ptr;
  wgpu_shim_queue_submit: (queue: ptr, commandBuffers: ptr, count: number) => void;

  wgpu_shim_begin_render_pass: (
    encoder: ptr,
    colorCount: number,
    colorAttachments: ptr,
    depthAttachment: ptr,
    occlusionQuerySet: ptr,
    timestampWrites: ptr,
  ) => ptr;
  wgpu_shim_render_pass_set_pipeline: (pass: ptr, pipeline: ptr) => void;
  wgpu_shim_render_pass_set_bind_group: (
    pass: ptr,
    groupIndex: number,
    bindGroup: ptr,
    dynamicOffsets: ptr,
    dynamicOffsetCount: number,
  ) => void;
  wgpu_shim_render_pass_set_vertex_buffer: (
    pass: ptr,
    slot: number,
    buffer: ptr,
    offset: bigint,
    size: bigint,
  ) => void;
  wgpu_shim_render_pass_set_index_buffer: (
    pass: ptr,
    buffer: ptr,
    format: number,
    offset: bigint,
    size: bigint,
  ) => void;
  wgpu_shim_render_pass_draw: (
    pass: ptr,
    vertexCount: number,
    instanceCount: number,
    firstVertex: number,
    firstInstance: number,
  ) => void;
  wgpu_shim_render_pass_draw_indexed: (
    pass: ptr,
    indexCount: number,
    instanceCount: number,
    firstIndex: number,
    baseVertex: number,
    firstInstance: number,
  ) => void;
  wgpu_shim_render_pass_end: (pass: ptr) => void;
  wgpu_shim_render_pass_replay: (pass: ptr, stream: ptr, wordCount: number) => number;
  wgpu_shim_compute_pass_replay: (pass: ptr, stream: ptr, wordCount: number) => number;
  wgpu_shim_render_pass_write_timestamp: (pass: ptr, querySet: ptr, queryIndex: number) => void;
  wgpu_shim_compute_pass_write_timestamp: (pass: ptr, querySet: ptr, queryIndex: number) => void;
  wgpu_shim_render_pass_set_scissor_rect: (
    pass: ptr,
    x: number,
    y: number,
    width: number,
    height: number,
  ) => void;
  wgpu_shim_render_pass_set_viewport: (
    pass: ptr,
    x: number,
    y: number,
    width: number,
    height: number,
    minDepth: number,
    maxDepth: number,
  ) => void;

  wgpu_shim_create_render_pipeline: (
    device: ptr,
    vertexShader: ptr,
    vertexEntry: string,
    fragmentShader: ptr,
    fragmentEntry: string,
    colorTargetCount: number,
    colorTargets: ptr,
    depthStencil: ptr,
    topology: number,
    stripIndexFormat: number,
    sampleCount: number,
    layout: ptr,
    cullMode: number,
    frontFace: number,
    vertexBufferCount: number,
    vertexBufferData: ptr,
  ) => ptr;

  wgpu_shim_create_compute_pipeline: (
    device: ptr,
    shader: ptr,
    entryPoint: string,
    layout: ptr,
  ) => ptr;

  wgpu_shim_begin_compute_pass: (encoder: ptr, timestampWrites: ptr) => ptr;
  wgpu_shim_compute_pass_set_pipeline: (pass: ptr, pipeline: ptr) => void;
  wgpu_shim_compute_pass_set_bind_group: (
    pass: ptr,
    groupIndex: number,
    bindGroup: ptr,
    dynamicOffsets: ptr,
    dynamicOffsetCount: number,
  ) => void;
  wgpu_shim_compute_pass_dispatch: (
    pass: ptr,
    x: number,
    y: number,
    z: number,
  ) => void;
  wgpu_shim_compute_pass_end: (pass: ptr) => void;

  wgpu_shim_copy_buffer_to_buffer: (
    encoder: ptr,
    src: ptr,
    srcOffset: bigint,
    dst: ptr,
    dstOffset: bigint,
    size: bigint,
  ) => void;
  wgpu_shim_copy_texture_to_buffer: (
    encoder: ptr,
    srcTexture: ptr,
    srcMipLevel: number,
    srcOriginX: number,
    srcOriginY: number,
    srcOriginZ: number,
    srcAspect: number,
    dstBuffer: ptr,
    dstOffset: bigint,
    dstBytesPerRow: number,
    dstRowsPerImage: number,
    copyW: number,
    copyH: number,
    copyD: number,
  ) => void;

  wgpu_shim_create_query_set: (device: ptr, type: number, count: number) => ptr;
  wgpu_shim_destroy_query_set: (querySet: ptr) => void;
  wgpu_shim_command_encoder_write_timestamp: (encoder: ptr, querySet: ptr, queryIndex: number) => void;
  wgpu_shim_resolve_query_set: (encoder: ptr, querySet: ptr, firstQuery: number, queryCount: number, destBuffer: ptr, destOffset: bigint) => void;
  wgpu_shim_render_pass_draw_indirect: (pass: ptr, buffer: ptr, offset: bigint) => void;
  wgpu_shim_render_pass_draw_indexed_indirect: (pass: ptr, buffer: ptr, offset: bigint) => void;
  wgpu_shim_compute_pass_dispatch_indirect: (pass: ptr, buffer: ptr, offset: bigint) => void;
  wgpu_shim_command_encoder_clear_buffer: (encoder: ptr, buffer: ptr, offset: bigint, size: bigint) => void;
  wgpu_shim_render_pass_set_blend_constant: (pass: ptr, r: number, g: number, b: number, a: number) => void;
  wgpu_shim_render_pass_set_stencil_reference: (pass: ptr, reference: number) => void;
  wgpu_shim_render_pass_begin_occlusion_query: (pass: ptr, queryIndex: number) => void;
  wgpu_shim_render_pass_end_occlusion_query: (pass: ptr) => void;
  wgpu_shim_copy_buffer_to_texture: (
    encoder: ptr, srcBuffer: ptr, srcOffset: bigint, srcBytesPerRow: number, srcRowsPerImage: number,
    dstTexture: ptr, dstMipLevel: number, dstOriginX: number, dstOriginY: number, dstOriginZ: number,
    dstAspect: number, copyW: number, copyH: number, copyD: number,
  ) => void;
  wgpu_shim_copy_texture_to_texture: (
    encoder: ptr,
    srcTexture: ptr, srcMipLevel: number, srcOriginX: number, srcOriginY: number, srcOriginZ: number, srcAspect: number,
    dstTexture: ptr, dstMipLevel: number, dstOriginX: number, dstOriginY: number, dstOriginZ: number, dstAspect: number,
    copyW: number, copyH: number, copyD: number,
  ) => void;
  wgpu_shim_render_pass_push_debug_group: (pass: ptr, label: string) => void;
  wgpu_shim_render_pass_pop_debug_group: (pass: ptr) => void;
  wgpu_shim_render_pass_insert_debug_marker: (pass: ptr, label: string) => void;
  wgpu_shim_compute_pass_push_debug_group: (pass: ptr, label: string) => void;
  wgpu_shim_compute_pass_pop_debug_group: (pass: ptr) => void;
  wgpu_shim_compute_pass_insert_debug_marker: (pass: ptr, label: string) => void;
  wgpu_shim_command_encoder_push_debug_group: (encoder: ptr, label: string) => void;
  wgpu_shim_command_encoder_pop_debug_group: (encoder: ptr) => void;
  wgpu_shim_command_encoder_insert_debug_marker: (encoder: ptr, label: string) => void;
  wgpu_shim_device_push_error_scope: (device: ptr, filter: number) => void;
  wgpu_shim_device_pop_error_scope: (device: ptr, outMsg: ptr, outMsgSize: number) => number;
  wgpu_shim_adapter_get_limits: (adapter: ptr, outBuffer: ptr) => number;
  wgpu_shim_device_get_limits: (device: ptr, outBuffer: ptr) => number;
  wgpu_shim_adapter_get_features: (adapter: ptr, outFeatures: ptr, maxCount: number) => number;
  wgpu_shim_adapter_get_info: (adapter: ptr, outBuf: ptr, outSize: number) => number;
  wgpu_shim_device_get_features: (device: ptr, outFeatures: ptr, maxCount: number) => number;
  wgpu_shim_queue_on_submitted_work_done: (queue: ptr) => void;

  wgpu_shim_surface_configure: (
    surface: ptr,
    device: ptr,
    format: number,
    usage: number,
    width: number,
    height: number,
    presentMode: number,
  ) => void;
  wgpu_shim_surface_get_current_texture: (surface: ptr, textureOut: ptr) => number;
  wgpu_shim_surface_present: (surface: ptr) => void;
  wgpu_shim_surface_unconfigure: (surface: ptr) => void;
  wgpu_shim_get_preferred_format: () => number;
  wgpu_shim_surface_pick_format: (
    surface: ptr,
    adapter: ptr,
    candidates: ptr,
    count: number,
  ) => number;

  // Release functions
  wgpu_shim_release_buffer: (p: ptr) => void;
  wgpu_shim_release_texture: (p: ptr) => void;
  wgpu_shim_release_texture_view: (p: ptr) => void;
  wgpu_shim_release_sampler: (p: ptr) => void;
  wgpu_shim_release_bind_group: (p: ptr) => void;
  wgpu_shim_release_bind_group_layout: (p: ptr) => void;
  wgpu_shim_release_pipeline_layout: (p: ptr) => void;
  wgpu_shim_release_render_pipeline: (p: ptr) => void;
  wgpu_shim_release_compute_pipeline: (p: ptr) => void;
  wgpu_shim_release_shader_module: (p: ptr) => void;
  wgpu_shim_release_command_buffer: (p: ptr) => void;
  wgpu_shim_release_command_encoder: (p: ptr) => void;
  wgpu_shim_release_device: (p: ptr) => void;
  wgpu_shim_release_adapter: (p: ptr) => void;
  wgpu_shim_release_instance: (p: ptr) => void;
  wgpu_shim_release_surface: (p: ptr) => void;
  wgpu_shim_release_query_set: (p: ptr) => void;
  wgpu_shim_release_render_pass: (p: ptr) => void;
  wgpu_shim_release_compute_pass: (p: ptr) => void;
  wgpu_shim_release_queue: (p: ptr) => void;
}
