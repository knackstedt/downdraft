/** @jsxImportSource ../dui */
// ============================================================================
// pickers.tsx — Dropdown (select menu), ContextMenu trigger.
//
// Menu open/close animates with keyframe enter (scaleY+fade) — the engine
// target runs these as compositor-class transform/opacity animations.
// ============================================================================

import type { Accessor } from "../dui";
import { Show } from "../dui";
import { dur, ease, frames, presets, tween } from "../dui/anim";
import { read, signal } from "../dui/signals";
import type { StyleInput } from "../dui/types";
import { elev, fs, rad, sp, th } from "./theme";

const menuIn = frames("dui-menu-in", [
  [0, { opacity: 0, transform: "scaleY(0.7) translateY(-4px)" }],
  [1, { opacity: 1, transform: "scaleY(1) translateY(0)" }],
]);

export function Dropdown(p: {
  options: string[];
  selected: number | Accessor<number>;
  onChange?: (i: number) => void;
  disabled?: boolean | Accessor<boolean>;
  width?: number;
  style?: StyleInput;
}) {
  const open = signal(false);
  const sel = () => read(p.selected);
  return (
    <view style={[{ position: "relative", display: "flex", direction: "column", alignSelf: "start" }, p.style ?? {}]}>
      <view
        data={{ open: () => open(), disabled: () => read(p.disabled ?? false), nav: "dropdown" }}
        style={[
          {
            display: "flex", direction: "row", align: "center", justify: "between", gap: sp.sm,
            minWidth: p.width ?? 160, height: 32, paddingX: sp.sm, radius: rad.sm,
            cursor: "default", userSelect: "none",
            transition: { props: "all", dur: dur.fast },
            disabled: { opacity: 0.45 },
          },
          () => ({
            bg: th((t) => t.elevated), color: th((t) => t.text),
            border: { width: 1, color: open() ? th((t) => t.focus) : th((t) => t.borderStrong) },
            hover: { bg: th((t) => t.borderStrong) },
          }),
        ]}
        onClick={() => { if (!read(p.disabled ?? false)) open.set(!open()); }}
      >
        <text style={{ size: fs.md, color: "inherit" }}>{() => p.options[sel()] ?? "—"}</text>
        <text style={[
          { size: 10, transition: { props: "transform", dur: dur.normal, ease: ease.springSoft } },
          () => ({ color: th((t) => t.textDim), transform: open() ? "rotate(180deg)" : "rotate(0deg)" }),
        ]}>▾</text>
      </view>
      <Show when={open}>
        <view
          animate={tween({ keyframes: menuIn, dur: dur.fast, ease: ease.emphasized })}
          style={[
            {
              position: "absolute", top: 36, left: 0, minWidth: p.width ?? 160, z: 20,
              radius: rad.sm, padding: 4, display: "flex", direction: "column",
              transformOrigin: "top center",
            },
            () => ({ bg: th((t) => t.elevated), border: { width: 1, color: th((t) => t.border) }, shadow: th((t) => elev[3](t)) }),
          ]}
        >
          {p.options.map((opt, i) => (
            <view
              data={{ checked: () => sel() === i, nav: "menuitem" }}
              style={[
                { paddingX: sp.sm, paddingY: 6, radius: rad.sm, cursor: "default", userSelect: "none",
                  display: "flex", direction: "row", justify: "between", align: "center",
                  transition: { props: "all", dur: dur.fast } },
                () => ({
                  color: th((t) => t.text),
                  hover: { bg: th((t) => t.border) },
                  checked: { bg: th((t) => t.selection) },
                }),
              ]}
              onClick={() => { p.onChange?.(i); open.set(false); }}
            >
              <text style={{ size: fs.md, color: "inherit" }}>{opt}</text>
              <text style={[
                { size: 11, transition: { props: "opacity", dur: dur.fast } },
                () => ({ color: th((t) => t.accent), opacity: sel() === i ? 1 : 0 }),
              ]}>✓</text>
            </view>
          ))}
        </view>
      </Show>
    </view>
  );
}

/** Right-click target demo — shows a menu at the pointer via absolute
 *  positioning inside the nearest positioned ancestor. */
export function ContextMenu(p: {
  x: number | Accessor<number>;
  y: number | Accessor<number>;
  items: { label: string; action?: () => void }[];
  onClose?: () => void;
}) {
  return (
    <view
      animate={tween({ keyframes: presets.scaleIn, dur: dur.fast, ease: ease.emphasized })}
      style={[
        {
          position: "absolute", z: 50, radius: rad.sm, padding: 4, minWidth: 150,
          display: "flex", direction: "column", transformOrigin: "top left",
        },
        () => ({
          left: read(p.x), top: read(p.y),
          bg: th((t) => t.elevated), border: { width: 1, color: th((t) => t.border) }, shadow: th((t) => elev[3](t)),
        }),
      ]}
    >
      {p.items.map((it) => (
        <view
          style={[
            { paddingX: sp.sm, paddingY: 6, radius: rad.sm, cursor: "default", userSelect: "none",
              transition: { props: "all", dur: dur.fast } },
            () => ({ color: th((t) => t.text), hover: { bg: th((t) => t.border) } }),
          ]}
          onClick={() => { it.action?.(); p.onClose?.(); }}
        >
          <text style={{ size: fs.sm, color: "inherit" }}>{it.label}</text>
        </view>
      ))}
    </view>
  );
}
