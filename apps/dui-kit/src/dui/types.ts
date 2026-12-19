// ============================================================================
// types.ts — the dui style/event/animation surface (docs/adr/0004).
//
// This is the typed CSS subset the retained engine will consume verbatim —
// the preview shim (preview.ts) maps it onto html-ui markup so the kit runs
// on Blitz today. Keep the shape engine-friendly: flat fields, typed unions,
// numbers = px.
// ============================================================================

import type { Accessor } from "./signals";

/** Length — number = px; string for %/em/auto. */
export type Len = number | string;
export type Color = string;
export type { Accessor };
export type Maybe<T> = T | Accessor<T>;

export interface BorderSide {
  width?: Len;
  color?: Color;
  style?: "solid" | "dashed" | "dotted";
}
export type Border =
  | Len
  | (BorderSide & { top?: BorderSide; right?: BorderSide; bottom?: BorderSide; left?: BorderSide });

export interface Shadow {
  x?: number; y?: number; blur?: number; spread?: number;
  color?: Color; inset?: boolean;
}

export type Fill =
  | Color
  | { linear: { angle?: number; stops: [Color] | [Color, number][] } }
  | { radial: { stops: [Color] | [Color, number][] } };

export type Align = "start" | "center" | "end" | "stretch" | "baseline";
export type Justify = "start" | "center" | "end" | "between" | "around" | "evenly";

export interface Transition {
  /** Props to animate — default "all". */
  props?: string | string[] | "all";
  dur?: number;            // ms
  ease?: string;           // CSS easing in preview; enum on engine
  delay?: number;
}

export interface Keyframe { at: number; style: Style }
export interface Keyframes { name?: string; frames: Keyframe[] }

export interface Animation {
  keyframes: Keyframes | string;
  dur?: number;            // ms, default 300
  ease?: string;
  delay?: number;
  iterations?: number | "infinite";
  direction?: "normal" | "reverse" | "alternate";
  fill?: "none" | "forwards" | "backwards" | "both";
}

export interface Style {
  // ── layout ──
  display?: "flex" | "grid" | "block" | "inline" | "none";
  direction?: "row" | "column" | "row-reverse" | "column-reverse";
  wrap?: "wrap" | "nowrap";
  gap?: Len; rowGap?: Len; colGap?: Len;
  align?: Align;                       // align-items
  justify?: Justify;                   // justify-content
  alignSelf?: Align | "auto";
  grow?: number; shrink?: number; basis?: Len;
  order?: number;
  width?: Len; height?: Len;
  minWidth?: Len; maxWidth?: Len; minHeight?: Len; maxHeight?: Len;
  aspect?: number;
  margin?: Len; marginX?: Len; marginY?: Len;
  marginTop?: Len; marginBottom?: Len; marginLeft?: Len; marginRight?: Len;
  padding?: Len; paddingX?: Len; paddingY?: Len;
  paddingTop?: Len; paddingBottom?: Len; paddingLeft?: Len; paddingRight?: Len;
  position?: "relative" | "absolute";
  top?: Len; right?: Len; bottom?: Len; left?: Len;
  overflow?: "visible" | "hidden" | "scroll" | "auto";
  overflowX?: "visible" | "hidden" | "scroll" | "auto";
  overflowY?: "visible" | "hidden" | "scroll" | "auto";
  z?: number;
  gridCols?: string;                   // grid-template-columns
  gridRows?: string;                   // grid-template-rows

  // ── box visuals ──
  bg?: Fill;
  radius?: Len | [Len, Len, Len, Len];
  border?: Border;
  borderTop?: BorderSide | Len; borderBottom?: BorderSide | Len;
  borderLeft?: BorderSide | Len; borderRight?: BorderSide | Len;
  shadow?: Shadow | Shadow[];
  opacity?: number;
  transform?: string;
  transformOrigin?: string;
  cursor?: string;
  pointerEvents?: "auto" | "none";
  outline?: string;

  // ── text ──
  color?: Color;
  font?: string;                       // family stack
  size?: Len;
  weight?: number | "normal" | "medium" | "semibold" | "bold";
  italic?: boolean;
  textAlign?: "left" | "center" | "right";
  lineHeight?: number | Len;
  letterSpacing?: Len;
  decoration?: "none" | "underline" | "line-through";
  decorationColor?: Color;
  nowrap?: boolean;
  whiteSpace?: "normal" | "nowrap" | "pre" | "pre-wrap";
  maxLines?: number;
  textShadow?: { x?: number; y?: number; blur?: number; color?: Color };
  userSelect?: "none" | "text";

  /** Property transitions — engine: applied to diffs on this node's style. */
  transition?: Transition | Transition[];

  // ── state variants (nested patches) ──
  hover?: Style; pressed?: Style; focused?: Style; disabled?: Style;
  checked?: Style; selected?: Style; open?: Style; invalid?: Style;
}

// ── events ──

export interface UiEvent {
  type: string;
  x?: number; y?: number;
  button?: number;
  mods: string[];
  key?: string; code?: string;
  value?: string;
  scrollTop?: number; scrollLeft?: number;
  /** Opaque node id — getRect/getAttr targets on the preview handle. */
  node?: number;
}

/** Accepted `style` shapes: a patch, accessor→patch(es), or a mixed array
 *  whose entries may themselves be accessors or arrays. */
export type StyleInput = Maybe<Style | Style[]>;

export interface ElementProps {
  id?: string;
  /** StyleInput or an array of StyleInputs. */
  style?: StyleInput | StyleInput[];
  /** data-* attribute bag — values may be accessors for live attr writes. */
  data?: Record<string, string | number | boolean | Accessor<string | number | boolean>>;
  /** Escape hatch: arbitrary element attributes (input type/value, img src…). */
  attrs?: Record<string, string | number | boolean | Accessor<string | number | boolean>>;
  /** Extra static class names (preview escape hatch for raw-css rules). */
  cls?: string;
  /** Preview-only escape hatch: raw CSS rule(s) appended to the panel
   *  stylesheet once — for selectors the typed style model can't express
   *  (descendant/parent-hover). The engine needs no equivalent. */
  css?: string;
  children?: unknown;
  /** Mount/keyframe animation(s). Accessor values re-apply on change —
   *  swapping the class replays the keyframes (on-demand shake etc.). */
  animate?: Maybe<Animation | Animation[] | undefined>;
  onClick?: (e: UiEvent) => void;
  onDoubleClick?: (e: UiEvent) => void;
  onPointerDown?: (e: UiEvent) => void;
  onPointerUp?: (e: UiEvent) => void;
  onPointerMove?: (e: UiEvent) => void;
  onInput?: (e: UiEvent) => void;
  onChange?: (e: UiEvent) => void;
  onKeyDown?: (e: UiEvent) => void;
  onKeyUp?: (e: UiEvent) => void;
  onFocus?: (e: UiEvent) => void;
  onBlur?: (e: UiEvent) => void;
  onScroll?: (e: UiEvent) => void;
  onContextMenu?: (e: UiEvent) => void;
}
