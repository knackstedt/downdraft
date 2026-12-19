/** @jsxImportSource ../dui */
// ============================================================================
// button.tsx — Button + IconButton.
//
// Capabilities shown: hover/pressed/disabled state variants, transform
// transitions (press squash), focus ring, loading state with spinner,
// semantic kinds through the theme.
// ============================================================================

import type { Accessor, Child, UiEvent } from "../dui";
import { ease } from "../dui/anim";
import { read } from "../dui/signals";
import type { StyleInput } from "../dui/types";
import { Spinner } from "./feedback";
import { fs, rad, sp, th } from "./theme";

export type ButtonKind = "normal" | "accent" | "danger" | "ghost";
export type ButtonSize = "sm" | "md" | "lg";

const SIZES: Record<ButtonSize, { h: number; px: number; fs: number }> = {
  sm: { h: 26, px: 10, fs: fs.sm },
  md: { h: 32, px: 14, fs: fs.md },
  lg: { h: 40, px: 18, fs: fs.lg },
};

export function Button(p: {
  kind?: ButtonKind;
  size?: ButtonSize;
  disabled?: boolean | Accessor<boolean>;
  loading?: boolean | Accessor<boolean>;
  toggled?: boolean | Accessor<boolean>;
  onPress?: (e: UiEvent) => void;
  children?: Child;
  style?: StyleInput;
  id?: string;
}) {
  const kind = p.kind ?? "normal";
  const sz = SIZES[p.size ?? "md"];
  const disabled = () => read(p.disabled ?? false) || read(p.loading ?? false);
  return (
    <view
      data={{
        disabled: () => disabled(),
        checked: () => (p.toggled === undefined ? false : !!read(p.toggled)),
        nav: "btn",
      }}
      style={[
        {
          display: "flex", direction: "row", align: "center", justify: "center",
          gap: sp.sm, height: sz.h, paddingX: sz.px, radius: rad.md,
          cursor: "default", userSelect: "none",
          transition: [
            { props: ["bg", "border", "color", "shadow"], dur: 150, ease: ease.standard },
            { props: ["transform", "opacity"], dur: 120, ease: ease.standard },
          ],
          pressed: { transform: "scale(0.965)" },
          disabled: { opacity: 0.45 },
        },
        () => {
          const t = th((x) => x);
          const base = kind === "accent"
            ? { bg: t.accent, color: t.accentText, border: { width: 1, color: t.accent } }
            : kind === "danger"
              ? { bg: t.danger, color: t.dangerText, border: { width: 1, color: t.danger } }
              : kind === "ghost"
                ? { bg: "transparent", color: t.text, border: { width: 1, color: "transparent" } }
                : { bg: t.elevated, color: t.text, border: { width: 1, color: t.borderStrong } };
          const hoverBg = kind === "accent" ? t.accentHover
            : kind === "danger" ? t.danger
            : kind === "ghost" ? t.border
            : t.borderStrong;
          return {
            ...base,
            hover: { bg: hoverBg },
            pressed: { transform: "scale(0.965)", bg: hoverBg },
            checked: { shadow: [{ y: 0, blur: 0, spread: 1, color: t.focus }], border: { width: 1, color: t.focus } },
            focused: { shadow: [{ y: 0, blur: 0, spread: 2, color: t.focus }] },
          };
        },
        () => ({ font: "sans-serif", size: sz.fs, weight: "medium" }),
        p.style ?? {},
      ]}
      onClick={p.onPress}
      id={p.id}
    >
      {typeof p.loading !== "undefined" && read(p.loading) ? <Spinner size={12} /> : null}
      <text style={{ size: sz.fs, weight: "medium", color: "inherit", userSelect: "none" }}>{p.children}</text>
    </view>
  );
}

export function IconButton(p: {
  glyph: string;
  size?: number;
  disabled?: boolean | Accessor<boolean>;
  onPress?: (e: UiEvent) => void;
  title?: string;
  toggled?: boolean | Accessor<boolean>;
}) {
  const s = p.size ?? 28;
  return (
    <Button
      kind="ghost"
      toggled={p.toggled}
      disabled={p.disabled}
      onPress={p.onPress}
      style={{ width: s, height: s, paddingX: 0, radius: rad.sm }}
    >
      {p.glyph}
    </Button>
  );
}
