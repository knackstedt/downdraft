// ============================================================================
// jsx-runtime.ts — JSX factory + type surface for the dui kit.
//
// .tsx files opt in with:  /** @jsxImportSource ./dui */   (path relative
// to the file). Emitted calls produce vnodes consumed by the preview
// compiler — or, later, serialized as ops to the retained tree.
// ============================================================================

import { Fragment, vnode, type Child, type Component, type VNode } from "./runtime";
import type { ImageProps, InputProps, ScrollProps, TextProps, ViewProps } from "./runtime";

export { Fragment };
export type { VNode, Child, Component };

export function jsx(t: VNode["t"], p: Record<string, unknown> | null): VNode { return vnode(t, p); }
export function jsxs(t: VNode["t"], p: Record<string, unknown> | null): VNode { return vnode(t, p); }
export function jsxDEV(t: VNode["t"], p: Record<string, unknown> | null): VNode { return vnode(t, p); }

export namespace JSX {
  export type Element = Child;
  export interface ElementChildrenAttribute { children: unknown }
  export interface IntrinsicElements {
    view: ViewProps;
    text: TextProps;
    image: ImageProps;
    scroll: ScrollProps;
    input: InputProps;
    textarea: InputProps;
  }
}
