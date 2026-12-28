// ============================================================================
// theme.ts — design tokens for the kit.
//
// Theme is a signal: every component reads theme() inside style accessors,
// so a swap re-classes the whole tree — the dynamic-style binding path in
// action. On the engine this becomes a per-node style op, not a class swap.
// ============================================================================

import { signal } from "../dui/signals";

export interface Theme {
  name: string;
  bg: string;            // app background
  surface: string;       // panels
  elevated: string;      // cards/menus above surface
  overlay: string;       // modal scrim
  border: string;
  borderStrong: string;
  text: string;
  textDim: string;
  textFaint: string;
  accent: string;
  accentHover: string;
  accentText: string;
  danger: string;
  dangerText: string;
  warn: string;
  good: string;
  focus: string;         // focus ring
  selection: string;
  shadow1: string;       // box-shadow colors
  shadow2: string;
  scroll: string;        // scrollbar thumb
}

export const themes: Record<"dark" | "light", Theme> = {
  dark: {
    name: "dark",
    bg: "#101014", surface: "#17171d", elevated: "#1f1f28", overlay: "rgba(8,8,12,0.6)",
    border: "#2a2a35", borderStrong: "#3a3a48",
    text: "#e8e8ee", textDim: "#a8a8b8", textFaint: "#6c6c7c",
    accent: "#5b8cff", accentHover: "#719aff", accentText: "#ffffff",
    danger: "#e5534b", dangerText: "#ffffff", warn: "#d9a13c", good: "#4caf6d",
    focus: "#5b8cff", selection: "#31435f",
    shadow1: "rgba(0,0,0,0.35)", shadow2: "rgba(0,0,0,0.55)",
    scroll: "#3a3a48",
  },
  light: {
    name: "light",
    bg: "#f2f2f5", surface: "#ffffff", elevated: "#f8f8fb", overlay: "rgba(30,30,40,0.35)",
    border: "#d9d9e2", borderStrong: "#b8b8c6",
    text: "#1c1c24", textDim: "#55556a", textFaint: "#8a8a9a",
    accent: "#3b6fe0", accentHover: "#2f5fc8", accentText: "#ffffff",
    danger: "#d0342c", dangerText: "#ffffff", warn: "#b07f1e", good: "#2f8a52",
    focus: "#3b6fe0", selection: "#c9d6f5",
    shadow1: "rgba(30,30,50,0.12)", shadow2: "rgba(30,30,50,0.22)",
    scroll: "#c2c2cf",
  },
};

export const theme = signal<Theme>(themes.dark);
export function setTheme(name: "dark" | "light"): void { theme.set(themes[name]); }

// spacing / radii / type scale (non-themed)
export const sp = { xs: 4, sm: 8, md: 12, lg: 16, xl: 24, xxl: 32 };
export const rad = { sm: 4, md: 8, lg: 12, xl: 16, pill: 999 };
export const fs = { xs: 10, sm: 12, md: 14, lg: 17, xl: 22, title: 28 };

export const elev = {
  0: [] as const,
  1: (t: Theme) => [{ y: 1, blur: 3, color: t.shadow1 }],
  2: (t: Theme) => [{ y: 3, blur: 10, color: t.shadow1 }, { y: 1, blur: 3, color: t.shadow1 }],
  3: (t: Theme) => [{ y: 8, blur: 28, color: t.shadow2 }, { y: 2, blur: 8, color: t.shadow1 }],
};

/** Themed value — `th((t) => t.accent)` reads the theme signal. Use inside
 *  `style={() => ({…})}` accessors (or any effect): the read subscribes the
 *  enclosing binding so a theme swap re-evaluates it. In a STATIC style
 *  object it evaluates once and never updates. */
export function th<T>(fn: (t: Theme) => T): T {
  return fn(theme());
}

/** Normalize a `style` prop into an array for spreading into style lists. */
export function arr<T>(s: T | T[] | undefined): T[] {
  if (s === undefined) return [];
  return Array.isArray(s) ? s : [s];
}
