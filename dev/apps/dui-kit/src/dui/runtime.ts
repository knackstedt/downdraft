// ============================================================================
// runtime.ts — vnode model + intrinsic elements + control components.
//
// Elements: <view> <text> <image> <scroll> <input> <textarea> — JSX
// intrinsics compiled by jsx-runtime.ts into vnodes. Components are plain
// functions; there is no vdom diff — fine-grained bindings (function
// children, accessor props) carry reactivity.
// ============================================================================

import type { Accessor } from "./signals";
import type { ElementProps } from "./types";

export const Fragment = Symbol.for("ddx.fragment");
export const REGION = Symbol.for("ddx.region");

export interface VNode {
  t: string | Component | typeof Fragment | typeof REGION;
  p: Record<string, unknown> | null;
  k?: unknown;
}
export type Component = (props: Record<string, unknown>) => Child;
export interface ChildAccessor { (): Child }
export type Child =
  | VNode | string | number | boolean | null | undefined
  | ChildAccessor | Child[];

export function vnode(t: VNode["t"], p: Record<string, unknown> | null): VNode {
  return { t, p, k: p?.key };
}

// ── intrinsic element prop types ──

export interface ViewProps extends ElementProps { children?: Child }
export interface TextProps extends ElementProps { children?: Child }
export interface ImageProps extends ElementProps {
  src: string | Accessor<string>;
  alt?: string;
}
export interface InputProps extends ElementProps {
  type?: "text" | "password" | "number";
  value?: string | number | Accessor<string | number>;
  placeholder?: string;
  disabled?: boolean | Accessor<boolean>;
  multiline?: boolean;
  rows?: number;
}
export interface ScrollProps extends ElementProps {
  horizontal?: boolean;
  children?: Child;
}

// ── control components ──

export interface ShowProps {
  when: boolean | Accessor<boolean>;
  children?: Child;
}
/** Conditional region — re-renders when `when` changes truthiness. */
export function Show(props: ShowProps): VNode {
  return { t: REGION, p: { kind: "show", when: props.when, children: props.children } };
}

export interface ForProps<T> {
  each: T[] | Accessor<T[]>;
  children: (item: T, index: number) => Child;
  /** Key extractor — the real engine does keyed reconciliation; the
   *  preview re-renders the region. */
  key?: (item: T) => string | number;
}
export function For<T>(props: ForProps<T>): VNode {
  return { t: REGION, p: { kind: "for", each: props.each, children: props.children } };
}
