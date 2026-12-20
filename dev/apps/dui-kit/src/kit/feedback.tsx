/** @jsxImportSource ../dui */
// ============================================================================
// feedback.tsx — Spinner, Progress, Skeleton.
//
// Keyframe-animation showcase: rotate, shimmer, indeterminate slide,
// value-width transition.
// ============================================================================

import { dur, ease, frames, presets, tween } from "../dui/anim";
import type { Accessor, Child } from "../dui";
import type { StyleInput } from "../dui/types";
import { read } from "../dui/signals";
import { rad, sp, th } from "./theme";

/** Border-ring spinner — a rotating conic illusion via border color sweep. */
export function Spinner(p: { size?: number; style?: StyleInput }) {
  const s = p.size ?? 16;
  return (
    <view
      animate={{ keyframes: presets.spin, dur: 800, ease: "linear", iterations: "infinite" }}
      style={[
        { width: s, height: s, radius: s / 2 },
        () => ({
          border: { width: Math.max(2, s / 8), color: th((t) => t.accent), style: "solid" },
          borderTop: { width: Math.max(2, s / 8), color: "transparent", style: "solid" },
        }),
        p.style ?? {},
      ]}
    />
  );
}

export type ProgressKind = "accent" | "good" | "warn" | "danger";

export function Progress(p: {
  value?: number | Accessor<number>;   // 0..100; undefined → indeterminate
  kind?: ProgressKind;
  height?: number;
  style?: StyleInput;
  showValue?: boolean;
}) {
  const h = p.height ?? 6;
  const fill = (t: { accent: string; good: string; warn: string; danger: string }) =>
    p.kind === "good" ? t.good : p.kind === "warn" ? t.warn : p.kind === "danger" ? t.danger : t.accent;
  return (
    <view style={[{ display: "flex", direction: "row", align: "center", gap: sp.sm }, p.style ?? {}]}>
      <view style={[
        { grow: 1, height: h, radius: h / 2, overflow: "hidden", position: "relative" },
        () => ({ bg: th((t) => t.border) }),
      ]}>
        {p.value === undefined ? (
          <view
            animate={{ keyframes: presets.indeterminate, dur: 1200, ease: ease.standard, iterations: "infinite" }}
            style={[{ position: "absolute", top: 0, height: h, radius: h / 2 }, () => ({ bg: fill(th((t) => t)) })]}
          />
        ) : (
          <view style={[
            {
              position: "absolute", top: 0, left: 0, height: h, radius: h / 2,
              transition: { props: ["width", "bg"], dur: dur.normal, ease: ease.standard },
            },
            () => ({ width: `${Math.max(0, Math.min(100, read(p.value ?? 0)))}%`, bg: fill(th((t) => t)) }),
          ]} />
        )}
      </view>
      {p.showValue ? (
        <text style={[() => ({ size: 11, color: th((t) => t.textDim), minWidth: 34, textAlign: "right" })]}>
          {() => `${Math.round(read(p.value ?? 0))}%`}
        </text>
      ) : null}
    </view>
  );
}

/** Loading placeholder with a shimmer sweep. */
export function Skeleton(p: { w?: number | string; h?: number; lines?: number; style?: StyleInput }) {
  const lines = p.lines ?? 1;
  return (
    <view style={[{ display: "flex", direction: "column", gap: sp.sm }, p.style ?? {}]}>
      {Array.from({ length: lines }, (_, i) => (
        <view style={[
          { width: i === lines - 1 && lines > 1 ? "70%" : (p.w ?? "100%"), height: p.h ?? 12, radius: rad.sm, overflow: "hidden", position: "relative" },
          () => ({ bg: th((t) => t.border) }),
        ]}>
          <view
            animate={{ keyframes: presets.shimmer, dur: 1400, ease: "linear", iterations: "infinite" }}
            style={[{ position: "absolute", top: 0, width: "45%", height: "100%" },
              () => ({ bg: th((t) => t.borderStrong) })]}
          />
        </view>
      ))}
    </view>
  );
}

/** Live badge that pulses — status change showcase. */
export function PulseDot(p: { color?: string | Accessor<string>; size?: number }) {
  const s = p.size ?? 8;
  return (
    <view
      animate={{ keyframes: presets.pulse, dur: 1600, ease: ease.standard, iterations: "infinite" }}
      style={[{ width: s, height: s, radius: s / 2 }, () => ({ bg: p.color ? read(p.color) : th((t) => t.good) })]}
    />
  );
}

/** One-shot attention tween helper (e.g., flash a row). */
export function flashAnim() {
  return tween({ keyframes: frames("dui-flash", [[0, { opacity: 0.3 }], [1, { opacity: 1 }]]), dur: 350 });
}

export function FragmentRow(p: { children?: Child }) {
  return <view style={{ display: "flex", direction: "row", align: "center", gap: sp.sm }}>{p.children}</view>;
}
