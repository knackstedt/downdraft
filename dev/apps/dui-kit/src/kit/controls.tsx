/** @jsxImportSource ../dui */
// ============================================================================
// controls.tsx — Checkbox, Switch, Radio, Segmented, Tabs.
//
// Capabilities: checked-variant transitions driven entirely by data-attr
// flips (thumb slide, ring grow, indicator slide) — the state-attr →
// transition pattern the engine animates on style diffs.
// ============================================================================

import { dur, ease } from "../dui/anim";
import type { Accessor } from "../dui";
import type { StyleInput } from "../dui/types";
import { read } from "../dui/signals";
import { fs, rad, sp, th } from "./theme";

// ── Checkbox ──

export function Checkbox(p: {
  checked: boolean | Accessor<boolean>;
  onChange?: (v: boolean) => void;
  label?: string;
  disabled?: boolean | Accessor<boolean>;
}) {
  const on = () => read(p.checked);
  return (
    <view
      data={{ checked: () => on(), disabled: () => read(p.disabled ?? false), nav: "check" }}
      style={[
        { display: "flex", direction: "row", align: "center", gap: sp.sm, cursor: "default", userSelect: "none",
          disabled: { opacity: 0.45 } },
      ]}
      onClick={() => { if (!read(p.disabled ?? false)) p.onChange?.(!on()); }}
    >
      <view style={[
        {
          width: 17, height: 17, radius: 4, display: "flex", align: "center", justify: "center",
          transition: { props: "all", dur: dur.fast, ease: ease.standard },
        },
        () => ({
          border: { width: 1.5, color: on() ? th((t) => t.accent) : th((t) => t.borderStrong) },
          bg: on() ? th((t) => t.accent) : "transparent",
        }),
      ]}>
        {/* checkmark pops in via scale transition on the checked flip */}
        <text style={[
          { size: 11, weight: "bold", lineHeight: 1, transition: { props: ["transform", "opacity"], dur: dur.fast, ease: ease.springSoft } },
          () => ({ color: th((t) => t.accentText), transform: on() ? "scale(1)" : "scale(0.2)", opacity: on() ? 1 : 0 }),
        ]}>✓</text>
      </view>
      {p.label ? <text style={[() => ({ size: fs.md, color: th((t) => t.text) })]}>{p.label}</text> : null}
    </view>
  );
}

// ── Switch ──

export function Switch(p: {
  checked: boolean | Accessor<boolean>;
  onChange?: (v: boolean) => void;
  label?: string;
  disabled?: boolean | Accessor<boolean>;
}) {
  const on = () => read(p.checked);
  const W = 38, H = 22, THUMB = 16;
  return (
    <view
      data={{ checked: () => on(), disabled: () => read(p.disabled ?? false), nav: "switch" }}
      style={[{ display: "flex", direction: "row", align: "center", gap: sp.sm, cursor: "default", userSelect: "none",
        disabled: { opacity: 0.45 } }]}
      onClick={() => { if (!read(p.disabled ?? false)) p.onChange?.(!on()); }}
    >
      <view style={[
        {
          width: W, height: H, radius: H / 2, position: "relative",
          transition: { props: ["bg", "border"], dur: dur.normal, ease: ease.standard },
        },
        () => ({ bg: on() ? th((t) => t.accent) : th((t) => t.borderStrong) }),
      ]}>
        <view style={[
          {
            position: "absolute", top: (H - THUMB) / 2, left: (H - THUMB) / 2,
            width: THUMB, height: THUMB, radius: THUMB / 2,
            // the thumb slide: transform + subtle stretch while toggling
            transition: { props: "all", dur: dur.normal, ease: ease.springSoft },
          },
          () => ({
            bg: "#ffffff",
            transform: on() ? `translateX(${W - THUMB - (H - THUMB)})` : "translateX(0)",
            shadow: [{ y: 1, blur: 2, color: "rgba(0,0,0,0.4)" }],
          }),
        ]} />
      </view>
      {p.label ? <text style={[() => ({ size: fs.md, color: th((t) => t.text) })]}>{p.label}</text> : null}
    </view>
  );
}

// ── Radio group ──

export function RadioGroup(p: {
  options: string[];
  selected: number | Accessor<number>;
  onChange?: (i: number) => void;
  disabled?: boolean | Accessor<boolean>;
}) {
  return (
    <view style={[{ display: "flex", direction: "column", gap: sp.sm, disabled: { opacity: 0.45 } }]}
      data={{ disabled: () => read(p.disabled ?? false) }}>
      {p.options.map((opt, i) => {
        const on = () => read(p.selected) === i;
        return (
          <view
            data={{ checked: () => on(), nav: "radio" }}
            style={[{ display: "flex", direction: "row", align: "center", gap: sp.sm, cursor: "default", userSelect: "none" }]}
            onClick={() => { if (!read(p.disabled ?? false)) p.onChange?.(i); }}
          >
            <view style={[
              { width: 17, height: 17, radius: 9, display: "flex", align: "center", justify: "center",
                transition: { props: "all", dur: dur.fast } },
              () => ({ border: { width: 1.5, color: on() ? th((t) => t.accent) : th((t) => t.borderStrong) } }),
            ]}>
              {/* inner dot grows in */}
              <view style={[
                { width: 9, height: 9, radius: 5, transition: { props: ["transform", "bg"], dur: dur.fast, ease: ease.springSoft } },
                () => ({ bg: th((t) => t.accent), transform: on() ? "scale(1)" : "scale(0)" }),
              ]} />
            </view>
            <text style={[() => ({ size: fs.md, color: th((t) => t.text) })]}>{opt}</text>
          </view>
        );
      })}
    </view>
  );
}

// ── Segmented control — sliding indicator ──

export function Segmented(p: {
  options: string[];
  selected: number | Accessor<number>;
  onChange?: (i: number) => void;
  style?: StyleInput;
}) {
  const sel = () => read(p.selected);
  const n = p.options.length;
  return (
    <view style={[
      { display: "flex", direction: "row", radius: rad.md, padding: 3, position: "relative", alignSelf: "start" },
      () => ({ bg: th((t) => t.elevated), border: { width: 1, color: th((t) => t.border) } }),
      p.style ?? {},
    ]}>
      {/* sliding indicator — position/width transition tracks selection */}
      <view style={[
        {
          position: "absolute", top: 3, height: "auto", radius: rad.sm,
          transition: { props: ["left", "width"], dur: dur.normal, ease: ease.springSoft },
        },
        () => ({
          bg: th((t) => t.surface), shadow: [{ y: 1, blur: 3, color: th((t) => t.shadow1) }],
          left: `calc(${sel() * (100 / n)}% + 3px)`, width: `calc(${100 / n}% - 6px)`, bottom: 3,
        }),
      ]} />
      {p.options.map((opt, i) => (
        <view
          data={{ checked: () => sel() === i, nav: "seg" }}
          style={[
            {
              paddingX: sp.md, paddingY: 5, radius: rad.sm, cursor: "default", userSelect: "none", z: 1,
              transition: { props: "all", dur: dur.fast },
            },
            () => ({ color: sel() === i ? th((t) => t.text) : th((t) => t.textDim) }),
          ]}
          onClick={() => p.onChange?.(i)}
        >
          <text style={{ size: fs.sm, weight: "medium", color: "inherit" }}>{opt}</text>
        </view>
      ))}
    </view>
  );
}

// ── Tabs — animated underline ──

export function Tabs(p: {
  tabs: string[];
  selected: number | Accessor<number>;
  onChange?: (i: number) => void;
  style?: StyleInput;
}) {
  const sel = () => read(p.selected);
  const n = p.tabs.length;
  return (
    <view style={[{ display: "flex", direction: "row", position: "relative", alignSelf: "stretch" }, p.style ?? {}]}>
      {p.tabs.map((tab, i) => (
        <view
          data={{ checked: () => sel() === i, nav: "tab" }}
          style={[
            { paddingX: sp.lg, paddingY: sp.sm, cursor: "default", userSelect: "none",
              transition: { props: "all", dur: dur.fast },
              hover: {} },
            () => ({ color: sel() === i ? th((t) => t.text) : th((t) => t.textDim),
              hover: { color: th((t) => t.text) } }),
          ]}
          onClick={() => p.onChange?.(i)}
        >
          <text style={{ size: fs.md, weight: selWeight(sel() === i), color: "inherit" }}>{tab}</text>
        </view>
      ))}
      {/* underline indicator */}
      <view style={[
        { position: "absolute", bottom: 0, height: 2, radius: 1,
          transition: { props: ["left", "width"], dur: dur.normal, ease: ease.springSoft } },
        () => ({ bg: th((t) => t.accent), left: `${sel() * (100 / n)}%`, width: `${100 / n}%` }),
      ]} />
    </view>
  );
}

function selWeight(on: boolean): "medium" | "semibold" {
  return on ? "semibold" : "medium";
}

// ── stepper (number +/-) ──

export function Stepper(p: {
  value: number | Accessor<number>;
  onChange?: (v: number) => void;
  min?: number; max?: number; step?: number;
  disabled?: boolean | Accessor<boolean>;
}) {
  const v = () => read(p.value);
  const clamp = (x: number) => Math.min(p.max ?? 999, Math.max(p.min ?? -999, x));
  const btn = (label: string, d: number) => (
    <view
      data={{ nav: "step" }}
      style={[
        { width: 24, height: 24, display: "flex", align: "center", justify: "center", radius: rad.sm,
          cursor: "default", userSelect: "none", transition: { props: "all", dur: dur.fast } },
        () => ({ bg: th((t) => t.elevated), color: th((t) => t.text), border: { width: 1, color: th((t) => t.border) },
          hover: { bg: th((t) => t.borderStrong) }, pressed: { transform: "scale(0.9)" } }),
      ]}
      onClick={() => { if (!read(p.disabled ?? false)) p.onChange?.(clamp(v() + d * (p.step ?? 1))); }}
    >
      <text style={{ size: fs.md, weight: "bold", color: "inherit" }}>{label}</text>
    </view>
  );
  return (
    <view style={[{ display: "flex", direction: "row", align: "center", gap: sp.xs, disabled: { opacity: 0.45 } }]}
      data={{ disabled: () => read(p.disabled ?? false) }}>
      {btn("−", -1)}
      <text style={[() => ({ size: fs.md, color: th((t) => t.text), minWidth: 28, textAlign: "center" })]}>{() => String(v())}</text>
      {btn("+", 1)}
    </view>
  );
}
