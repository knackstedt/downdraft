/** @jsxImportSource ../dui */
// ============================================================================
// slider.tsx — Slider.
//
// Drag: pointerdown takes capture (the backend emits pointermove only while
// a button is held — drag routing lands here), moves update the value,
// pointerup releases. Thumb hover-grow + pressed-grow via variants; fill
// width follows the value signal through a style binding.
// ============================================================================

import { activePanel } from "../dui";
import { dur, ease } from "../dui/anim";
import type { Accessor, Signal, UiEvent } from "../dui";
import type { StyleInput } from "../dui/types";
import { read, signal } from "../dui/signals";
import { fs, th } from "./theme";
import { Label } from "./primitives";

export function Slider(p: {
  value: number | Accessor<number> | Signal<number>;
  onChange?: (v: number) => void;
  min?: number; max?: number; step?: number;
  label?: string;
  showValue?: boolean;
  disabled?: boolean | Accessor<boolean>;
  style?: StyleInput;
}) {
  const min = p.min ?? 0, max = p.max ?? 100;
  const v = () => read(p.value as number | Accessor<number>);
  const frac = () => Math.max(0, Math.min(1, (v() - min) / (max - min)));
  const trackRect = signal<{ x: number; w: number } | null>(null);
  const dragging = signal(false);

  const setFromX = (x: number) => {
    const r = trackRect();
    if (!r || r.w <= 0) return;
    const f = Math.max(0, Math.min(1, (x - r.x) / r.w));
    let nv = min + f * (max - min);
    if (p.step) nv = Math.round(nv / p.step) * p.step;
    nv = Math.min(max, Math.max(min, nv));
    if (typeof p.value === "function" && "set" in p.value) (p.value as Signal<number>).set(nv);
    p.onChange?.(nv);
  };

  const onDown = (e: UiEvent) => {
    if (read(p.disabled ?? false)) return;
    dragging.set(true);
    // Resolve the track rect once per gesture (preview is async).
    const node = e.node;
    if (node && activePanel) {
      void activePanel.handle.getRect(node).then((r) => {
        if (r) { trackRect.set({ x: r.x, w: r.w }); if (e.x !== undefined) setFromX(e.x); }
      });
    }
  };

  return (
    <view style={[{ display: "flex", direction: "column", gap: 4, disabled: { opacity: 0.45 } },
      p.style ?? {}]}
      data={{ disabled: () => read(p.disabled ?? false) }}
    >
      {p.label || p.showValue ? (
        <view style={{ display: "flex", direction: "row", justify: "between" }}>
          {p.label ? <Label dim>{p.label}</Label> : <view />}
          {p.showValue ? <Label>{() => String(Math.round(v()))}</Label> : null}
        </view>
      ) : null}
      <view
        data={{ nav: "slider" }}
        style={[{ position: "relative", height: 22, display: "flex", align: "center", cursor: "default", userSelect: "none" }]}
        onPointerDown={onDown}
        onPointerMove={(e) => { if (dragging() && e.x !== undefined) setFromX(e.x); }}
        onPointerUp={() => dragging.set(false)}
      >
        {/* rail */}
        <view style={[{ width: "100%", height: 5, radius: 3, position: "relative", overflow: "hidden" },
          () => ({ bg: th((t) => t.border) })]}>
          {/* fill */}
          <view style={[
            { position: "absolute", left: 0, top: 0, height: "100%", transition: { props: ["width", "bg"], dur: dur.fast } },
            () => ({ width: `${frac() * 100}%`, bg: th((t) => t.accent) }),
          ]} />
        </view>
        {/* thumb */}
        <view style={[
          {
            position: "absolute", top: "50%", width: 16, height: 16, radius: 8,
            transform: "translate(-50%,-50%)",
            transition: { props: ["left", "transform", "shadow"], dur: dur.fast, ease: ease.springSoft },
            hover: { transform: "translate(-50%,-50%) scale(1.15)" },
            pressed: { transform: "translate(-50%,-50%) scale(1.25)" },
          },
          () => ({
            left: `${frac() * 100}%`,
            bg: "#ffffff",
            shadow: [{ y: 1, blur: 3, color: "rgba(0,0,0,0.45)" }, { y: 0, blur: 0, spread: 1, color: th((t) => t.accent) }],
          }),
        ]} />
      </view>
      {/* value tooltip while dragging */}
      {p.showValue ? (
        <text style={[
          { size: fs.xs, position: "absolute" as const, opacity: 0 },
          () => ({ opacity: dragging() ? 1 : 0, transition: { props: "opacity", dur: 120 } }),
        ]}>{() => String(Math.round(v()))}</text>
      ) : null}
    </view>
  );
}
