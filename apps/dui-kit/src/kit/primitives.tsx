/** @jsxImportSource ../dui */
// ============================================================================
// primitives.tsx — layout + text building blocks.
// ============================================================================

import type { Child, UiEvent } from "../dui";
import type { Style, StyleInput } from "../dui/types";
import { arr, fs, sp, th } from "./theme";

export function Row(p: { style?: StyleInput | StyleInput[]; gap?: number; align?: Style["align"]; justify?: Style["justify"]; children?: Child }) {
  return (
    <view style={[{ display: "flex", direction: "row", align: "center", gap: p.gap ?? sp.sm }, ...arr(p.style)]}>
      {p.children}
    </view>
  );
}

export function Col(p: { style?: StyleInput | StyleInput[]; gap?: number; children?: Child }) {
  return (
    <view style={[{ display: "flex", direction: "column", gap: p.gap ?? sp.sm }, ...arr(p.style)]}>
      {p.children}
    </view>
  );
}

export function Spacer(p: { size?: number }) {
  return <view style={{ grow: 1, basis: 0, minWidth: p.size ?? 0, minHeight: p.size ?? 0 }} />;
}

export function Divider(p: { vertical?: boolean; style?: StyleInput }) {
  return (
    <view style={[p.vertical
      ? { width: 1, alignSelf: "stretch" as const, marginY: 2 }
      : { height: 1, alignSelf: "stretch" as const, marginX: 2 },
      () => ({ bg: th((t) => t.border) }), p.style ?? {}]} />
  );
}

export function Label(p: { children?: Child; style?: StyleInput | StyleInput[]; dim?: boolean; size?: number }) {
  return (
    <text style={[
      () => ({ size: p.size ?? fs.sm, color: th((t) => (p.dim ? t.textDim : t.text)) }),
      { transition: { props: "all", dur: 200 } },
      ...arr(p.style),
    ]}>
      {p.children}
    </text>
  );
}

export function Heading(p: { children?: Child; level?: 1 | 2 | 3 }) {
  const size = p.level === 1 ? fs.xl : p.level === 2 ? fs.lg : fs.md;
  return (
    <text style={[{ size, weight: "semibold", marginBottom: sp.xs, transition: { props: "all", dur: 200 } }, () => ({ color: th((t) => t.text) })]}>
      {p.children}
    </text>
  );
}

export type BadgeKind = "neutral" | "accent" | "good" | "warn" | "danger";

export function Badge(p: { kind?: BadgeKind; children?: Child; style?: StyleInput }) {
  const kind = p.kind ?? "neutral";
  return (
    <text style={[
      {
        size: fs.xs, weight: "semibold", paddingX: 7, paddingY: 2, radius: 999,
        transition: { props: "all", dur: 200 },
      },
      () => ({
        bg: th((t) => kind === "accent" ? t.accent : kind === "good" ? t.good : kind === "warn" ? t.warn : kind === "danger" ? t.danger : t.borderStrong),
        color: th((t) => kind === "neutral" ? t.text : t.accentText),
      }),
      p.style ?? {},
    ]}>
      {p.children}
    </text>
  );
}

/** Muted code/readout chip. */
export function Code(p: { children?: Child; style?: StyleInput }) {
  return (
    <text style={[
      { size: fs.sm, paddingX: 6, paddingY: 2, radius: 4, whiteSpace: "pre-wrap" },
      () => ({ bg: th((t) => t.elevated), color: th((t) => t.textDim), border: { width: 1, color: th((t) => t.border) } }),
      p.style ?? {},
    ]}>
      {p.children}
    </text>
  );
}

/** Section card that wraps demo groups in the gallery. */
export function Panel(p: { title?: string; note?: string; children?: Child; style?: StyleInput; onContextMenu?: (e: UiEvent) => void }) {
  return (
    <view style={[
      { display: "flex", direction: "column", gap: sp.sm, padding: sp.lg, radius: 12 },
      () => ({ bg: th((t) => t.surface), border: { width: 1, color: th((t) => t.border) }, shadow: [{ y: 1, blur: 3, color: th((t) => t.shadow1) }] }),
      p.style ?? {},
    ]} onContextMenu={p.onContextMenu}>
      {p.title ? <Heading level={3}>{p.title}</Heading> : null}
      {p.children}
      {p.note ? <Label dim style={{ size: 11 }}>{p.note}</Label> : null}
    </view>
  );
}
