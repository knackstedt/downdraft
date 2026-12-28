// ============================================================================
// automation-marker.ts — screen-space chrome marking automation-harness
// instances.
//
// When an app process is launched by the automation harness (launchApp /
// `draft test` / `draft mcp run` — anything that sets DOWNDRAFT_AUTOMATION,
// DOWNDRAFT_HEADLESS, or DOWNDRAFT_HEADED), AppRenderer installs an
// AutomationMarkerCompositor: a magenta frame border plus a top-left
// "AUTOMATION" chip drawn on top of the final frame. Because it is composited
// into the surface itself, the marker shows up both on visible (headed)
// windows AND in capture_screenshot output — so a slow software-rendered
// automation frame is never mistaken for a real performance regression.
// ============================================================================

import { createValidatedShaderModule } from "./shader-validator";
import { getGlyphPattern, GLYPH_H, GLYPH_W } from "../debug-draw/ascii-font";
import type { ScreenUiCompositor } from "../module/renderer-module";

import AUTOMATION_MARKER_SHADER from "./shaders/automation-marker.wgsl?raw" with { type: "text" };

const MARKER_TEXT = "AUTOMATION";
const TEXT_SCALE = 2;

/**
 * True when this process was launched by the automation harness. The harness
 * (launchApp, `draft test`) always sets exactly one of DOWNDRAFT_HEADLESS /
 * DOWNDRAFT_HEADED; DOWNDRAFT_AUTOMATION is the explicit forward-compatible
 * signal. Deliberately NOT keyed off DOWNDRAFT_MCP — MCP is enabled in
 * ordinary `draft dev` sessions too.
 */
export function isAutomationHarness(): boolean {
  if (typeof process === "undefined" || !process.env) return false;
  // Explicit opt-out wins — harness launches that need unmarked frames
  // (e.g. visual-regression captures) pass DOWNDRAFT_AUTOMATION=0.
  if (process.env.DOWNDRAFT_AUTOMATION === "0") return false;
  return process.env.DOWNDRAFT_AUTOMATION === "1"
    || process.env.DOWNDRAFT_HEADLESS === "1"
    || process.env.DOWNDRAFT_HEADED === "1";
}

/** Bake the marker text ("AUTOMATION") into an r8unorm mask, TEXT_SCALE×
 *  nearest-neighbour, one glyph cell per character. */
export function bakeMarkerTextMask(text: string = MARKER_TEXT, scale: number = TEXT_SCALE): { data: Uint8Array; width: number; height: number } {
  const width = text.length * GLYPH_W * scale;
  const height = GLYPH_H * scale;
  const data = new Uint8Array(width * height);
  for (let i = 0; i < text.length; i++) {
    const pattern = getGlyphPattern(text[i]);
    const baseX = i * GLYPH_W * scale;
    for (let gy = 0; gy < GLYPH_H; gy++) {
      const rowStr = pattern[gy] ?? "........";
      for (let gx = 0; gx < GLYPH_W; gx++) {
        if (rowStr[gx] !== "X") continue;
        for (let sy = 0; sy < scale; sy++) {
          for (let sx = 0; sx < scale; sx++) {
            data[(gy * scale + sy) * width + baseX + gx * scale + sx] = 255;
          }
        }
      }
    }
  }
  return { data, width, height };
}

/**
 * ScreenUiCompositor drawing the automation frame border + chip. Self-contained
 * (own pipeline, uniform buffer, text-mask texture) so AppRenderer can install
 * it without any module-system plumbing. Order 10000 — above every app and
 * tooling compositor (devtools overlay uses 1000).
 */
export class AutomationMarkerCompositor implements ScreenUiCompositor {
  readonly order = 10000;
  private device: GPUDevice;
  private pipeline: GPURenderPipeline;
  private uniformBuffer: GPUBuffer;
  private bindGroup: GPUBindGroup;
  private textTexture: GPUTexture;
  private textWidth: number;
  private textHeight: number;
  private lastW = 0;
  private lastH = 0;
  private dirtyOnce = true;
  private disposed = false;

  constructor(device: GPUDevice, targetFormat: GPUTextureFormat) {
    this.device = device;

    const mask = bakeMarkerTextMask();
    this.textWidth = mask.width;
    this.textHeight = mask.height;
    this.textTexture = device.createTexture({
      size: [mask.width, mask.height],
      format: "r8unorm",
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
    device.queue.writeTexture(
      { texture: this.textTexture },
      mask.data as unknown as BufferSource,
      { bytesPerRow: mask.width, rowsPerImage: mask.height },
      [mask.width, mask.height],
    );
    const sampler = device.createSampler({ magFilter: "nearest", minFilter: "nearest" });

    this.uniformBuffer = device.createBuffer({
      size: 16,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });

    const shader = createValidatedShaderModule(device, { code: AUTOMATION_MARKER_SHADER, label: "AutomationMarker" });
    this.pipeline = device.createRenderPipeline({
      layout: "auto",
      vertex: { module: shader, entryPoint: "vs_main" },
      fragment: {
        module: shader,
        entryPoint: "fs_main",
        targets: [{
          format: targetFormat,
          blend: {
            color: { srcFactor: "src-alpha", dstFactor: "one-minus-src-alpha", operation: "add" },
            alpha: { srcFactor: "one", dstFactor: "one-minus-src-alpha", operation: "add" },
          },
        }],
      },
      primitive: { topology: "triangle-list" },
    });

    this.bindGroup = device.createBindGroup({
      layout: this.pipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: this.uniformBuffer } },
        { binding: 1, resource: this.textTexture.createView() },
        { binding: 2, resource: sampler },
      ],
    });
  }

  hasContent(): boolean {
    return !this.disposed;
  }

  /** The marker is static — it must dirty exactly once so damage-gated
   *  renderers present it, then never force frames on its own. App redraws
   *  re-composite it automatically. */
  takeDirty(): boolean {
    const was = this.dirtyOnce;
    this.dirtyOnce = false;
    return was;
  }

  render(pass: GPURenderPassEncoder, surfaceWidth: number, surfaceHeight: number): void {
    if (this.disposed) return;
    if (surfaceWidth !== this.lastW || surfaceHeight !== this.lastH) {
      this.lastW = surfaceWidth;
      this.lastH = surfaceHeight;
      const uniforms = new Float32Array([surfaceWidth, surfaceHeight, this.textWidth, this.textHeight]);
      this.device.queue.writeBuffer(this.uniformBuffer, 0, uniforms as unknown as BufferSource);
      this.dirtyOnce = true;
    }
    pass.setPipeline(this.pipeline);
    pass.setBindGroup(0, this.bindGroup);
    pass.draw(3, 1, 0, 0);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.uniformBuffer.destroy();
    this.textTexture.destroy();
  }
}
