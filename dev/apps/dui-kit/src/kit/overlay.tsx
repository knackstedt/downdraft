/** @jsxImportSource ../dui */
// ============================================================================
// overlay.tsx — Modal, Tooltip, Toast stack, Popover.
//
// Enter animations are real today (keyframes play on insert). Exit is
// emulated: components expose a `closing` phase that replays an exit
// keyframe, then unmounts — the engine's `exit` descriptor does this
// natively.
// ============================================================================

import type { Accessor, Child } from "../dui";
import { dur, ease, frames, presets, tween } from "../dui/anim";
import { read, signal } from "../dui/signals";
import type { StyleInput } from "../dui/types";
import { Button } from "./button";
import { Row } from "./primitives";
import { elev, fs, rad, sp, th } from "./theme";

// ── Modal ──

const scrimIn = frames("dui-scrim-in", [[0, { opacity: 0 }], [1, { opacity: 1 }]]);
const scrimOut = frames("dui-scrim-out", [[0, { opacity: 1 }], [1, { opacity: 0 }]]);
const cardOut = frames("dui-card-out", [[0, { opacity: 1, transform: "scale(1)" }], [1, { opacity: 0, transform: "scale(0.94)" }]]);

export function Modal(p: {
  open: boolean | Accessor<boolean>;
  onClose?: () => void;
  title?: string;
  children?: Child;
  width?: number;
}) {
  // Engine-agnostic exit: `closing` holds the tree mounted through the
  // exit keyframe, then unmounts (engine: the `exit` descriptor does this
  // without app code).
  const closing = signal(false);
  const requestClose = () => {
    if (closing()) return;
    closing.set(true);
    setTimeout(() => { closing.set(false); p.onClose?.(); }, 160);
  };
  return (
    <view
      animate={() => (closing()
        ? tween({ keyframes: scrimOut, dur: 150, ease: ease.standard, fill: "forwards" })
        : tween({ keyframes: scrimIn, dur: dur.normal, ease: ease.standard }))}
      style={[
        {
          position: "absolute", top: 0, left: 0, right: 0, bottom: 0, z: 40,
          display: "flex", align: "center", justify: "center",
        },
        () => ({ bg: th((t) => t.overlay) }),
      ]}
      onClick={(e) => { if (e.node !== undefined) requestClose(); }}
    >
      <view
        animate={() => (closing()
          ? tween({ keyframes: cardOut, dur: 150, ease: ease.accelerate, fill: "forwards" })
          : tween({ keyframes: presets.scaleIn, dur: dur.normal, ease: ease.emphasized }))}
        style={[
          { width: p.width ?? 420, radius: rad.lg, padding: sp.xl, display: "flex", direction: "column", gap: sp.md },
          () => ({ bg: th((t) => t.surface), border: { width: 1, color: th((t) => t.border) }, shadow: th((t) => elev[3](t)) }),
        ]}
        onClick={(e) => { /* swallow: backdrop closes, card doesn't */ void e; }}
      >
        {p.title ? <text style={[{ size: fs.lg, weight: "semibold" }, () => ({ color: th((t) => t.text) })]}>{p.title}</text> : null}
        {p.children}
        <Row justify="end" style={{ marginTop: sp.sm }}>
          <Button kind="ghost" onPress={requestClose}>Cancel</Button>
          <Button kind="accent" onPress={requestClose}>Done</Button>
        </Row>
      </view>
    </view>
  );
}

// ── Tooltip — hover-triggered with delayed fade-in ──

let tipSeq = 0;

export function Tooltip(p: { text: string; children?: Child; side?: "top" | "bottom" }) {
  const above = (p.side ?? "top") === "top";
  const cls = `tip${tipSeq++}`;
  return (
    <view
      cls={`${cls}w`}
      css={`.${cls}w:hover .${cls}b{opacity:1;transition-delay:350ms}`}
      style={[{ position: "relative", display: "flex", direction: "column", alignSelf: "start" }]}
    >
      <view
        cls={`${cls}b`}
        style={[
          {
            position: "absolute", [above ? "bottom" : "top"]: "110%", left: "50%",
            transform: "translateX(-50%)",
            paddingX: sp.sm, paddingY: 4, radius: rad.sm, z: 30, whiteSpace: "nowrap",
            pointerEvents: "none",
            opacity: 0,
            transition: { props: "opacity", dur: 120 },
          },
          () => ({ bg: th((t) => t.text), color: th((t) => t.bg) }),
        ]}
      >
        <text style={{ size: fs.xs, color: "inherit" }}>{p.text}</text>
      </view>
      {p.children}
    </view>
  );
}

// ── Toast stack ──

export interface Toast { id: number; kind: "info" | "good" | "warn" | "danger"; text: string }

export function Toasts(p: { toasts: Toast[] | Accessor<Toast[]>; onDismiss?: (id: number) => void }) {
  return (
    <view style={[
      { position: "absolute", right: sp.lg, bottom: sp.lg, z: 60, display: "flex", direction: "column", gap: sp.sm, width: 300 },
    ]}>
      {readArr(p.toasts).map((t) => (
        <view
          animate={[
            tween({ keyframes: presets.slideInRight, dur: dur.normal, ease: ease.emphasized }),
          ]}
          style={[
            {
              display: "flex", direction: "row", align: "center", gap: sp.sm,
              paddingX: sp.md, paddingY: sp.sm, radius: rad.md,
              borderLeft: { width: 3, color: "transparent" },
            },
            () => ({
              bg: th((th2) => th2.elevated),
              shadow: th((th2) => elev[2](th2)),
              borderLeft: { width: 3, color: toastColor(t.kind, th((x) => x)) },
            }),
          ]}
        >
          <view style={[{ width: 8, height: 8, radius: 4 }, () => ({ bg: toastColor(t.kind, th((x) => x)) })]} />
          <text style={[{ size: fs.sm, grow: 1 }, () => ({ color: th((th2) => th2.text) })]}>{t.text}</text>
          <text
            style={[{ size: fs.sm, cursor: "default", paddingX: 4, transition: { props: "all", dur: dur.fast } },
              () => ({ color: th((th2) => th2.textFaint), hover: { color: th((th2) => th2.text) } })]}
            onClick={() => p.onDismiss?.(t.id)}
          >✕</text>
        </view>
      ))}
    </view>
  );
}

function readArr(v: Toast[] | Accessor<Toast[]>): Toast[] {
  return read(v as Toast[] | Accessor<Toast[]>) as Toast[];
}

function toastColor(kind: Toast["kind"], t: { accent: string; good: string; warn: string; danger: string }): string {
  return kind === "good" ? t.good : kind === "warn" ? t.warn : kind === "danger" ? t.danger : t.accent;
}

// ── Popover — anchored content card ──

export function Popover(p: {
  open: boolean | Accessor<boolean>;
  anchor?: "bottom" | "top";
  children?: Child;
  style?: StyleInput;
}) {
  const below = (p.anchor ?? "bottom") === "bottom";
  return (
    <view
      animate={tween({ keyframes: presets.scaleIn, dur: dur.fast, ease: ease.emphasized })}
      style={[
        {
          position: "absolute", [below ? "top" : "bottom"]: "105%", left: 0, z: 30,
          radius: rad.md, padding: sp.md, transformOrigin: below ? "top left" : "bottom left",
        },
        () => ({ bg: th((t) => t.elevated), border: { width: 1, color: th((t) => t.border) }, shadow: th((t) => elev[3](t)) }),
        p.style ?? {},
      ]}
    >
      {p.children}
    </view>
  );
}

