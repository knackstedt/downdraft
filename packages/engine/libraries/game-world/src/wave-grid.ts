// ============================================================================
// WaveGrid — CPU wave-equation heightfield shared by the renderer (surface
// displacement) and the sim (floating-prop bobbing). "Sim"-mode liquid bodies
// own one per side; both are disturbed by the same splash events so the
// visual surface and the physical surface agree.
//
// Damped leapfrog wave equation: next = h + (h - prev)*damp + c²·laplacian.
// c²=0.25 keeps the 2D scheme comfortably under the CFL limit (0.5); damping
// applies to the velocity term only. Mask + outer ring pinned to 0 — the ring
// is never stepped, so disturb() must not deposit there (it would persist and
// pump the interior).
// ============================================================================

export class WaveGrid {
  nx: number;
  nz: number;
  h0: Float32Array;
  h1: Float32Array;
  mask: Float32Array;
  damping: number;
  texW: number;
  texH: number;

  constructor(nx: number, nz: number, mask: Float32Array, damping: number) {
    this.nx = nx + 1; this.nz = nz + 1;
    this.texW = nx + 1; this.texH = nz + 1;
    const n = this.texW * this.texH;
    this.h0 = new Float32Array(n);
    this.h1 = new Float32Array(n);
    this.mask = mask;
    this.damping = damping;
  }

  /** Deposit a gaussian bump at rect-space (u,v). amp>0 = raise. */
  disturb(u: number, v: number, amp: number, radiusU: number): void {
    const cx = u * (this.texW - 1), cz = v * (this.texH - 1);
    const r = Math.max(1.5, radiusU * (this.texW - 1));
    const x0 = Math.max(1, Math.floor(cx - r * 2)), x1 = Math.min(this.texW - 2, Math.ceil(cx + r * 2));
    const z0 = Math.max(1, Math.floor(cz - r * 2)), z1 = Math.min(this.texH - 2, Math.ceil(cz + r * 2));
    for (let j = z0; j <= z1; j++) {
      for (let i = x0; i <= x1; i++) {
        const o = j * this.texW + i;
        if (this.mask[o] < 0.5) continue;
        const dx = i - cx, dz = j - cz;
        const d2 = (dx * dx + dz * dz) / (r * r);
        if (d2 > 4) continue;
        this.h0[o] += amp * Math.exp(-d2);
      }
    }
  }

  /** Bilinear surface-height sample at rect-space (u,v), 0 outside. */
  sample(u: number, v: number): number {
    const fx = u * (this.texW - 1), fz = v * (this.texH - 1);
    if (fx < 0 || fz < 0 || fx > this.texW - 1 || fz > this.texH - 1) return 0;
    const x0 = Math.min(this.texW - 2, Math.floor(fx)), z0 = Math.min(this.texH - 2, Math.floor(fz));
    const tx = fx - x0, tz = fz - z0;
    const o = z0 * this.texW + x0;
    const h00 = this.h0[o], h10 = this.h0[o + 1];
    const h01 = this.h0[o + this.texW], h11 = this.h0[o + this.texW + 1];
    return (h00 * (1 - tx) + h10 * tx) * (1 - tz) + (h01 * (1 - tx) + h11 * tx) * tz;
  }

  step(): void {
    const { h0, h1, mask, texW, texH, damping } = this;
    const C2 = 0.25, MAX = 0.8;
    for (let j = 1; j < texH - 1; j++) {
      for (let i = 1; i < texW - 1; i++) {
        const o = j * texW + i;
        if (mask[o] < 0.5) { h1[o] = 0; continue; }
        const lap = h0[o - 1] + h0[o + 1] + h0[o - texW] + h0[o + texW] - 4 * h0[o];
        const next = h0[o] + (h0[o] - h1[o]) * damping + C2 * lap;
        h1[o] = next > MAX ? MAX : next < -MAX ? -MAX : next;
      }
    }
    // Pin the outer ring (never stepped — would otherwise hold stale deposits).
    for (let i = 0; i < texW; i++) { h1[i] = 0; h1[(texH - 1) * texW + i] = 0; }
    for (let j = 0; j < texH; j++) { h1[j * texW] = 0; h1[j * texW + texW - 1] = 0; }
    // Swap.
    this.h1 = h0;
    this.h0 = h1;
  }
}
