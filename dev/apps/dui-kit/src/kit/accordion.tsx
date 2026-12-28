/** @jsxImportSource ../dui */
// ============================================================================
// accordion.tsx — collapsible sections.
//
// Expand/collapse via max-height transition (bounded — the engine does real
// layout-animated height) + rotating caret.
// ============================================================================

import { dur, ease } from "../dui/anim";
import type { Accessor, Child } from "../dui";
import type { StyleInput } from "../dui/types";
import { read, signal } from "../dui/signals";
import { fs, rad, sp, th } from "./theme";

export function Accordion(p: {
  title: string;
  open?: boolean | Accessor<boolean>;
  onToggle?: (open: boolean) => void;
  children?: Child;
  /** Upper bound for the animated max-height (preview-only constraint). */
  maxH?: number;
  style?: StyleInput;
}) {
  const own = signal(false);
  const open = () => (p.open !== undefined ? read(p.open) : own());
  const toggle = () => {
    const next = !open();
    if (p.open === undefined) own.set(next);
    p.onToggle?.(next);
  };
  return (
    <view style={[
      { display: "flex", direction: "column", radius: rad.md, overflow: "hidden",
        transition: { props: "all", dur: dur.fast } },
      () => ({ bg: th((t) => t.elevated), border: { width: 1, color: th((t) => t.border) } }),
      p.style ?? {},
    ]}>
      <view
        data={{ open: () => open(), nav: "acc" }}
        style={[
          { display: "flex", direction: "row", align: "center", gap: sp.sm, paddingX: sp.md, paddingY: sp.sm,
            cursor: "default", userSelect: "none", transition: { props: "all", dur: dur.fast } },
          () => ({ color: th((t) => t.text), hover: { bg: th((t) => t.border) } }),
        ]}
        onClick={toggle}
      >
        <text style={[
          { size: 10, transition: { props: "transform", dur: dur.normal, ease: ease.springSoft } },
          () => ({ color: th((t) => t.textDim), transform: open() ? "rotate(90deg)" : "rotate(0deg)" }),
        ]}>▶</text>
        <text style={{ size: fs.md, weight: "medium", color: "inherit" }}>{p.title}</text>
      </view>
      <view style={[
        {
          overflow: "hidden",
          // bounded max-height slide — engine animates real layout height
          transition: [
            { props: ["maxHeight", "opacity"], dur: dur.normal, ease: ease.standard },
          ],
        },
        () => ({ maxHeight: open() ? (p.maxH ?? 400) : 0, opacity: open() ? 1 : 0 }),
      ]}>
        <view style={{ paddingX: sp.md, paddingBottom: sp.md, display: "flex", direction: "column", gap: sp.sm }}>
          {p.children}
        </view>
      </view>
    </view>
  );
}
