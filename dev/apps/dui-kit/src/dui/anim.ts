// ============================================================================
// anim.ts — animation descriptors + easing tokens + presets.
//
// Engine semantics: descriptors serialize as `animate` ops evaluated on the
// worker clock (springs/tweens/keyframes); transform/opacity targets are
// compositor-class. Preview semantics: keyframes/tweens map to CSS
// animations/transitions; springs approximate to a cubic-bezier.
// ============================================================================

import type { Animation, Keyframe, Keyframes, Style, Transition } from "./types";

// ── easings (CSS strings in preview; enum-backed on the engine) ──

export const ease = {
  standard: "cubic-bezier(0.2, 0, 0, 1)",
  decelerate: "cubic-bezier(0, 0, 0.2, 1)",
  accelerate: "cubic-bezier(0.4, 0, 1, 1)",
  emphasized: "cubic-bezier(0.05, 0.7, 0.1, 1)",
  linear: "linear",
  // Spring approximations for the preview — on the engine, spring()
  // simulates on the worker clock instead.
  springSoft: "cubic-bezier(0.34, 1.56, 0.64, 1)",
  springSnappy: "cubic-bezier(0.5, 1.8, 0.4, 0.9)",
} as const;

export const dur = { instant: 80, fast: 150, normal: 250, slow: 400, dramatic: 700 } as const;

// ── descriptor builders ──

export function keyframes(name: string, frames: Keyframe[]): Keyframes {
  return { name, frames };
}

export function tween(anim: Omit<Animation, "keyframes"> & { keyframes: Keyframes | string }): Animation {
  return { dur: dur.normal, ease: ease.standard, fill: "both", ...anim };
}

/** Spring descriptor — preview degrades to springSoft/springSnappy bezier;
 *  the engine integrates (stiffness/damping/mass) per frame. */
export function spring(opts: {
  keyframes: Keyframes | string;
  stiffness?: number; damping?: number; mass?: number;
  dur?: number; delay?: number;
}): Animation & { stiffness?: number; damping?: number; mass?: number } {
  const { stiffness = 170, damping = 18 } = opts;
  return {
    keyframes: opts.keyframes,
    dur: opts.dur ?? 500,
    delay: opts.delay,
    ease: damping >= stiffness * 0.15 ? ease.springSoft : ease.springSnappy,
    fill: "both",
    stiffness, damping, mass: opts.mass,
  };
}

/** `style.transition` helper — engine applies on style diffs. */
export function transition(props: string[] | "all", ms = dur.normal, e: string = ease.standard, delay = 0): Transition {
  return { props, dur: ms, ease: e, delay };
}

// ── shared keyframe presets ──

const S = (style: Style) => style;

export const presets = {
  fadeIn: keyframes("dui-fade-in", [{ at: 0, style: S({ opacity: 0 }) }, { at: 1, style: S({ opacity: 1 }) }]),
  fadeOut: keyframes("dui-fade-out", [{ at: 0, style: S({ opacity: 1 }) }, { at: 1, style: S({ opacity: 0 }) }]),
  slideUp: keyframes("dui-slide-up", [
    { at: 0, style: S({ opacity: 0, transform: "translateY(14px)" }) },
    { at: 1, style: S({ opacity: 1, transform: "translateY(0)" }) },
  ]),
  slideDown: keyframes("dui-slide-down", [
    { at: 0, style: S({ opacity: 0, transform: "translateY(-14px)" }) },
    { at: 1, style: S({ opacity: 1, transform: "translateY(0)" }) },
  ]),
  slideInRight: keyframes("dui-slide-right", [
    { at: 0, style: S({ opacity: 0, transform: "translateX(24px)" }) },
    { at: 1, style: S({ opacity: 1, transform: "translateX(0)" }) },
  ]),
  scaleIn: keyframes("dui-scale-in", [
    { at: 0, style: S({ opacity: 0, transform: "scale(0.92)" }) },
    { at: 1, style: S({ opacity: 1, transform: "scale(1)" }) },
  ]),
  pop: keyframes("dui-pop", [
    { at: 0, style: S({ transform: "scale(1)" }) },
    { at: 0.45, style: S({ transform: "scale(1.35)" }) },
    { at: 1, style: S({ transform: "scale(1)" }) },
  ]),
  spin: keyframes("dui-spin", [
    { at: 0, style: S({ transform: "rotate(0deg)" }) },
    { at: 1, style: S({ transform: "rotate(360deg)" }) },
  ]),
  pulse: keyframes("dui-pulse", [
    { at: 0, style: S({ opacity: 1 }) },
    { at: 0.5, style: S({ opacity: 0.45 }) },
    { at: 1, style: S({ opacity: 1 }) },
  ]),
  shimmer: keyframes("dui-shimmer", [
    { at: 0, style: S({ transform: "translateX(-100%)" }) },
    { at: 1, style: S({ transform: "translateX(220%)" }) },
  ]),
  shake: keyframes("dui-shake", [
    { at: 0, style: S({ transform: "translateX(0)" }) },
    { at: 0.2, style: S({ transform: "translateX(-7px)" }) },
    { at: 0.4, style: S({ transform: "translateX(6px)" }) },
    { at: 0.6, style: S({ transform: "translateX(-4px)" }) },
    { at: 0.8, style: S({ transform: "translateX(2px)" }) },
    { at: 1, style: S({ transform: "translateX(0)" }) },
  ]),
  indeterminate: keyframes("dui-indet", [
    { at: 0, style: S({ left: "-35%", width: "35%" }) },
    { at: 0.6, style: S({ left: "55%", width: "55%" }) },
    { at: 1, style: S({ left: "100%", width: "8%" }) },
  ]),
} as const;

/** Re-key a preset's transform around a custom name (style overrides). */
export function frames(name: string, list: [number, Style][]): Keyframes {
  return keyframes(name, list.map(([at, style]) => ({ at, style })));
}
