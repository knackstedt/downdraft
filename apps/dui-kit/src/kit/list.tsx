/** @jsxImportSource ../dui */
// ============================================================================
// list.tsx — ListView rows + Card.
//
// Row hover/selected transitions, item enter animation (slide+fade plays on
// insert), card hover-elevation.
// ============================================================================

import { dur, ease, presets, tween } from "../dui/anim";
import type { Accessor, Child } from "../dui";
import type { StyleInput } from "../dui/types";
import { read } from "../dui/signals";
import { fs, rad, sp, th, elev } from "./theme";

export interface ListItem {
  id: string | number;
  label: string;
  detail?: string;
  icon?: string;
}

export function ListView(p: {
  items: ListItem[] | Accessor<ListItem[]>;
  selected?: number | string | Accessor<number | string | null> | null;
  onSelect?: (item: ListItem, i: number) => void;
  enterAnim?: boolean;
  style?: StyleInput;
  rowStyle?: StyleInput;
}) {
  const sel = () => (p.selected === undefined ? null : read(p.selected));
  return (
    <view style={[{ display: "flex", direction: "column" }, p.style ?? {}]}>
      {(typeof p.items === "function" ? p.items() : p.items).map((it, i) => (
        <view
          data={{ selected: () => sel() === it.id || sel() === i, nav: "row" }}
          animate={p.enterAnim !== false ? tween({ keyframes: presets.slideUp, dur: dur.normal, ease: ease.emphasized }) : undefined}
          style={[
            {
              display: "flex", direction: "row", align: "center", gap: sp.sm,
              paddingX: sp.md, paddingY: sp.sm, cursor: "default", userSelect: "none",
              transition: { props: "all", dur: dur.fast },
              borderBottom: { width: 1, color: "transparent" },
            },
            () => ({
              color: th((t) => t.text),
              borderBottom: { width: 1, color: th((t) => t.border) },
              hover: { bg: th((t) => t.elevated) },
              selected: { bg: th((t) => t.selection) },
              pressed: { transform: "scale(0.995)" },
            }),
            p.rowStyle ?? {},
          ]}
          onClick={() => p.onSelect?.(it, i)}
        >
          {it.icon ? <text style={{ size: fs.md, width: 18, textAlign: "center" }}>{it.icon}</text> : null}
          <text style={{ size: fs.md, color: "inherit", grow: 1 }}>{it.label}</text>
          {it.detail ? <text style={[() => ({ size: fs.sm, color: th((t) => t.textDim) })]}>{it.detail}</text> : null}
        </view>
      ))}
    </view>
  );
}

/** Card — hover lift + elevation transition; press sinks. */
export function Card(p: {
  children?: Child;
  onPress?: () => void;
  style?: StyleInput;
}) {
  return (
    <view
      style={[
        {
          radius: rad.lg, padding: sp.lg, display: "flex", direction: "column", gap: sp.sm,
          cursor: p.onPress ? "default" : "auto",
          transition: [
            { props: ["transform", "shadow", "bg", "border"], dur: dur.normal, ease: ease.standard },
          ],
          pressed: p.onPress ? { transform: "translateY(0) scale(0.99)" } : {},
        },
        () => ({
          bg: th((t) => t.surface),
          border: { width: 1, color: th((t) => t.border) },
          shadow: th((t) => elev[1](t)),
          hover: p.onPress
            ? { transform: "translateY(-3px)", shadow: th((t) => elev[2](t)), border: { width: 1, color: th((t) => t.borderStrong) } }
            : {},
        }),
        p.style ?? {},
      ]}
      onClick={p.onPress ? () => p.onPress?.() : undefined}
    >
      {p.children}
    </view>
  );
}
