// ============================================================================
// preview.ts — dui API over modules/html-ui (Blitz), so the kit runs today.
//
//   vnode tree ──compile──▶ markup + generated stylesheet ──▶ ui.mount()
//   signals ──bindings──▶ panel mutation ops (setInnerHtml/setAttr/…)
//   data-h handlers ──▶ panel.onEvent dispatch (drag capture included)
//
// Fidelity notes vs the target engine:
//  - transitions/keyframes are real (Blitz runs a CSS animation clock);
//    springs degrade to springSoft/springSnappy beziers.
//  - `enter` animations play on mount; `exit` isn't previewable — components
//    emulate it with a closing state + timeout (see kit/overlay.tsx).
//  - Fine-grained children re-render as tiny innerHTML regions — semantically
//    the same binding, at Blitz's reparse cost (which is the thing being
//    replaced; see docs/adr/0004).
// ============================================================================

import type { OsrDomEvent } from "@downdraft/engine/libraries/blitz-ui/native-osr-ffi";
import type { HtmlUiContext, UiPanelHandle } from "@downdraft/engine/modules/html-ui";
import { Fragment, REGION, type Child, type VNode } from "./runtime";
import { effect, read, type Accessor, type Dispose } from "./signals";
import type { Animation, Border, BorderSide, Fill, Keyframes, Shadow, Style, Transition, UiEvent } from "./types";

// ── style → css ──

const MAP: Record<string, string> = {
  display: "display", direction: "flex-direction", wrap: "flex-wrap",
  gap: "gap", rowGap: "row-gap", colGap: "column-gap",
  align: "align-items", justify: "justify-content", alignSelf: "align-self",
  grow: "flex-grow", shrink: "flex-shrink", basis: "flex-basis", order: "order",
  width: "width", height: "height", minWidth: "min-width", maxWidth: "max-width",
  minHeight: "min-height", maxHeight: "max-height", aspect: "aspect-ratio",
  margin: "margin", marginTop: "margin-top", marginBottom: "margin-bottom",
  marginLeft: "margin-left", marginRight: "margin-right",
  padding: "padding", paddingTop: "padding-top", paddingBottom: "padding-bottom",
  paddingLeft: "padding-left", paddingRight: "padding-right",
  position: "position", top: "top", right: "right", bottom: "bottom", left: "left",
  overflow: "overflow", overflowX: "overflow-x", overflowY: "overflow-y",
  z: "z-index", gridCols: "grid-template-columns", gridRows: "grid-template-rows",
  opacity: "opacity", transform: "transform", transformOrigin: "transform-origin",
  cursor: "cursor", pointerEvents: "pointer-events", outline: "outline",
  color: "color", font: "font-family", size: "font-size", weight: "font-weight",
  textAlign: "text-align", letterSpacing: "letter-spacing",
  decoration: "text-decoration", decorationColor: "text-decoration-color",
  whiteSpace: "white-space", userSelect: "user-select",
};

const DIMLESS = new Set(["grow", "shrink", "order", "z", "opacity", "weight", "aspect", "lineHeight"]);
const VARIANTS: Record<string, string> = {
  hover: ":hover", pressed: ":active", focused: ":focus",
  disabled: ":disabled,[data-disabled=\"true\"]",
  checked: "[data-checked=\"true\"]", selected: "[data-selected=\"true\"]",
  open: "[data-open=\"true\"]", invalid: "[data-invalid=\"true\"]",
};
const STATE_KEYS = new Set([...Object.keys(VARIANTS), "transition"]);

function dim(v: number | string | undefined): string {
  if (v === undefined) return "";
  return typeof v === "number" ? `${v}px` : v;
}

function fillCss(bg: Fill): string {
  if (typeof bg === "string") return `background:${bg};`;
  if ("linear" in bg) {
    const stops = bg.linear.stops.map((s) => `${s[0]}${s[1] !== undefined ? ` ${s[1]}%` : ""}`).join(",");
    return `background:linear-gradient(${bg.linear.angle ?? 180}deg,${stops});`;
  }
  const stops = bg.radial.stops.map((s) => `${s[0]}${s[1] !== undefined ? ` ${s[1]}%` : ""}`).join(",");
  return `background:radial-gradient(circle,${stops});`;
}

function borderSideCss(b: BorderSide | number | string): string {
  const s: BorderSide = typeof b === "object" ? b : { width: b };
  return `${dim(s.width ?? 1)} ${s.style ?? "solid"} ${s.color ?? "currentColor"}`;
}

function shadowCss(sh: Shadow): string {
  return `${sh.inset ? "inset " : ""}${dim(sh.x ?? 0)} ${dim(sh.y ?? 0)} ${dim(sh.blur ?? 0)}${sh.spread ? ` ${dim(sh.spread)}` : ""} ${sh.color ?? "rgba(0,0,0,0.4)"}`;
}

function transitionCss(t: Transition): string {
  const props = !t.props || t.props === "all"
    ? "all"
    : (Array.isArray(t.props) ? t.props : [t.props]).map((p) => MAP[p] ?? p).join(",");
  return `${props} ${t.dur ?? 250}ms ${t.ease ?? "ease"} ${t.delay ?? 0}ms`;
}

/** Emit css declarations for one style patch (no variants/transition). */
function decls(s: Style): string {
  let out = "";
  for (const [k, v] of Object.entries(s)) {
    if (v === undefined || v === null || STATE_KEYS.has(k)) continue;
    switch (k) {
      case "bg": out += fillCss(v as Fill); continue;
      case "radius":
        out += Array.isArray(v) ? `border-radius:${v.map(dim).join(" ")};` : `border-radius:${dim(v as number | string)};`;
        continue;
      case "border": {
        const b = v as Border;
        if (typeof b === "object" && b !== null) {
          if (b.width !== undefined || b.color !== undefined || b.style !== undefined) out += `border:${borderSideCss(b)};`;
          (["top", "right", "bottom", "left"] as const).forEach((side) => {
            const sv = b[side];
            if (sv) out += `border-${side}:${borderSideCss(sv)};`;
          });
        } else out += `border:${borderSideCss(b as number | string)};`;
        continue;
      }
      case "borderTop": case "borderBottom": case "borderLeft": case "borderRight":
        out += `${MAP[k] ?? `border-${k.slice(6).toLowerCase()}`}:${borderSideCss(v as BorderSide | number | string)};`.replace(/^border-[A-Z]/, (m) => m.toLowerCase());
        continue;
      case "shadow": out += `box-shadow:${(Array.isArray(v) ? v : [v]).map(shadowCss).join(",")};`; continue;
      case "italic": if (v) out += "font-style:italic;"; continue;
      case "nowrap": if (v) out += "white-space:nowrap;"; continue;
      case "maxLines": out += `display:-webkit-box;-webkit-line-clamp:${v};-webkit-box-orient:vertical;overflow:hidden;`; continue;
      case "textShadow": {
        const sh = v as { x?: number; y?: number; blur?: number; color?: string };
        out += `text-shadow:${dim(sh.x ?? 0)} ${dim(sh.y ?? 0)} ${dim(sh.blur ?? 0)} ${sh.color ?? "rgba(0,0,0,0.5)"};`;
        continue;
      }
      case "marginX": out += `margin-left:${dim(v as number | string)};margin-right:${dim(v as number | string)};`; continue;
      case "marginY": out += `margin-top:${dim(v as number | string)};margin-bottom:${dim(v as number | string)};`; continue;
      case "paddingX": out += `padding-left:${dim(v as number | string)};padding-right:${dim(v as number | string)};`; continue;
      case "paddingY": out += `padding-top:${dim(v as number | string)};padding-bottom:${dim(v as number | string)};`; continue;
      case "lineHeight": out += `line-height:${typeof v === "number" && v > 4 ? `${v}px` : v};`; continue;
      case "wrap": out += `flex-wrap:${v === "wrap" ? "wrap" : "nowrap"};`; continue;
      case "align": out += `align-items:${v === "start" || v === "end" ? `flex-${v}` : v};`; continue;
      case "alignSelf": out += `align-self:${v === "start" || v === "end" ? `flex-${v}` : v};`; continue;
      case "justify": out += `justify-content:${v === "between" ? "space-between" : v === "around" ? "space-around" : v === "evenly" ? "space-evenly" : v === "start" || v === "end" ? `flex-${v}` : v};`; continue;
      default: {
        const prop = MAP[k];
        if (prop) out += `${prop}:${DIMLESS.has(k) ? v : dim(v as number | string)};`;
      }
    }
  }
  return out;
}

// ── stylesheet registry ──

class Sheet {
  private rules = new Map<string, string>();   // className → full rule text
  private keyed = new Map<string, string>();   // keyframes name → css
  private byStyle = new Map<string, string>(); // style json → className
  private seq = 0;
  dirty = false;

  private add(cls: string, rule: string): void {
    if (!this.rules.has(cls)) { this.rules.set(cls, rule); this.dirty = true; }
  }

  keyframes(kf: Keyframes): string {
    const name = kf.name ?? `k${this.seq++}`;
    if (!this.keyed.has(name)) {
      const frames = kf.frames.map((f) => `${Math.round(f.at * 100)}%{${decls(f.style)}}`).join("");
      this.keyed.set(name, `@keyframes ${name}{${frames}}`);
      this.dirty = true;
    }
    return name;
  }

  private animCss(a: Animation): string {
    const name = typeof a.keyframes === "string" ? a.keyframes : this.keyframes(a.keyframes);
    const iter = a.iterations === "infinite" ? "infinite" : (a.iterations ?? 1);
    return `${name} ${a.dur ?? 300}ms ${a.ease ?? "ease"} ${a.delay ?? 0}ms ${iter} ${a.direction ?? "normal"} ${a.fill ?? "both"}`;
  }

  /** style patch + optional animate list → stable class name. */
  cls(s: Style, anims?: Animation | Animation[]): string {
    const key = JSON.stringify([s, anims ?? null]);
    const hit = this.byStyle.get(key);
    if (hit) return hit;
    const cls = `d${this.seq++}`;
    let rule = `.${cls}{${decls(s)}${s.transition ? `transition:${(Array.isArray(s.transition) ? s.transition : [s.transition]).map(transitionCss).join(",")};` : ""}}`;
    for (const [state, sel] of Object.entries(VARIANTS)) {
      const patch = s[state as keyof Style] as Style | undefined;
      if (!patch) continue;
      for (const one of sel.split(",")) rule += `.${cls}${one}{${decls(patch)}}`;
    }
    if (anims) rule += `.${cls}{animation:${(Array.isArray(anims) ? anims : [anims]).map((a) => this.animCss(a)).join(",")};}`;
    this.add(cls, rule);
    this.byStyle.set(key, cls);
    return cls;
  }

  private raws = new Set<string>();
  private rawRules: string[] = [];

  /** Append a literal css rule once (escape hatch — descendant selectors
   *  the typed style model can't express). */
  raw(rule: string): void {
    if (this.raws.has(rule)) return;
    this.raws.add(rule);
    this.rawRules.push(rule);
    this.dirty = true;
  }

  css(): string {
    this.dirty = false;
    return [...this.rules.values()].join("\n") + "\n" + [...this.keyed.values()].join("\n") + "\n" + this.rawRules.join("\n");
  }
}

// ── compile context (per mounted panel) ──

type HandlerMap = Partial<Record<string, (e: UiEvent) => void>>;

interface Binding {
  sel: string;
  kind: "style" | "attrs" | "region";
  fn: () => unknown;
  region?: string;          // owning region id (disposed when region re-renders)
  armed?: boolean;
  effectIdx?: number;       // index into ctx.effects
}

interface Ctx {
  sheet: Sheet;
  seq: number;
  handlers: Map<string, HandlerMap>;
  bindings: Binding[];
  regionOwned: Map<string, Set<number>>; // region binding idx -> binding indices it created
  effects: Dispose[];
  mounted: boolean;
  panel: UiPanelHandle | null;
  flushCss: () => void;
}

const HANDLER_PROPS: Record<string, string> = {
  onClick: "click", onDoubleClick: "dblclick", onPointerDown: "mousedown",
  onPointerUp: "mouseup", onPointerMove: "pointermove", onInput: "input",
  onKeyDown: "keydown", onKeyUp: "keyup", onFocus: "focus", onBlur: "blur",
  onScroll: "scroll", onContextMenu: "contextmenu",
};

function esc(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

const TAGS: Record<string, string> = {
  view: "div", text: "span", scroll: "div", image: "img", input: "input", textarea: "textarea",
};

function compileChild(ctx: Ctx, c: Child, inText: boolean, region?: string): string {
  if (c === undefined || c === null || typeof c === "boolean") return "";
  if (Array.isArray(c)) return c.map((x) => compileChild(ctx, x, inText, region)).join("");
  if (typeof c === "string" || typeof c === "number") return esc(String(c));
  if (typeof c === "function") {
    // Accessor child → tiny region binding.
    const id = `b${ctx.seq++}`;
    const fn = c as Accessor<Child>;
    const html = compileChild(ctx, fn(), inText, region);
    const idx = ctx.bindings.length;
    ctx.bindings.push({ sel: `[data-r="${id}"]`, kind: "region", fn, region });
    if (region) ctx.regionOwned.get(region)?.add(idx);
    return `<${inText ? "span" : "div"} data-r="${id}">${html}</${inText ? "span" : "div"}>`;
  }
  return compileNode(ctx, c, inText, region);
}

function compileNode(ctx: Ctx, v: VNode, inText: boolean, region?: string): string {
  const { t, p } = v;
  if (t === Fragment) return compileChild(ctx, p?.children as Child, inText, region);
  if (t === REGION) {
    const kind = p?.kind as string;
    const id = `b${ctx.seq++}`;
    const fn: Accessor<Child> = kind === "show"
      ? () => (read(p?.when as boolean | Accessor<boolean>) ? (p?.children as Child) : null)
      : () => {
          const each = read(p?.each as Child[] | Accessor<Child[]>) as unknown[];
          const render = p?.children as ((x: unknown, i: number) => Child) | undefined;
          return each.map((item, i) => (render ? render(item, i) : null));
        };
    const html = compileChild(ctx, fn(), inText, id);
    const idx = ctx.bindings.length;
    ctx.bindings.push({ sel: `[data-r="${id}"]`, kind: "region", fn, region });
    if (region) ctx.regionOwned.get(region)?.add(idx);
    ctx.regionOwned.set(id, new Set());
    return `<${inText ? "span" : "div"} data-r="${id}">${html}</${inText ? "span" : "div"}>`;
  }
  if (typeof t === "function") {
    return compileChild(ctx, t({ ...p }), inText, region);
  }

  // ── intrinsic element ──
  const tag = TAGS[t] ?? t;
  const props = (p ?? {}) as Record<string, unknown>;
  let attrs = "";
  let cls = "";
  let dynStyle = false;
  let dynAttr = false;

  const styleProp = props.style;
  if (styleProp !== undefined) {
    const arr = Array.isArray(styleProp) ? styleProp : [styleProp];
    if (arr.some((s) => typeof s === "function")) {
      dynStyle = true;
    } else {
      arr.forEach((s) => { cls += ` ${ctx.sheet.cls(s as Style)}`; });
    }
  }
  const animProp = props.animate as
    | Animation | Animation[] | Accessor<Animation | Animation[] | undefined> | undefined;
  const animFn = typeof animProp === "function"
    ? (animProp as Accessor<Animation | Animation[] | undefined>)
    : null;
  if (animProp && !animFn) cls += ` ${ctx.sheet.cls({}, animProp as Animation | Animation[])}`;
  if (animFn) dynStyle = true;
  if (typeof props.cls === "string") cls += ` ${props.cls}`;
  if (typeof props.css === "string") ctx.sheet.raw(props.css as string);
  if (t === "scroll") {
    const horiz = props.horizontal === true;
    ctx.sheet.raw(horiz
      ? ".dui-scroll-x{overflow-x:auto;overflow-y:hidden}"
      : ".dui-scroll{overflow-y:auto;overflow-x:hidden}");
    cls += horiz ? " dui-scroll-x" : " dui-scroll";
  }

  const hmap: HandlerMap = {};
  let hasHandlers = false;
  for (const [prop, evName] of Object.entries(HANDLER_PROPS)) {
    const fn = props[prop];
    if (typeof fn === "function") { hmap[evName] = fn as (e: UiEvent) => void; hasHandlers = true; }
  }
  if (hasHandlers) {
    const hid = `h${ctx.seq++}`;
    ctx.handlers.set(hid, hmap);
    attrs += ` data-h="${hid}"`;
    // data-action lets onAction() subscribers see semantic clicks too.
    if (hmap.click) attrs += ` data-action="dui:press" data-h="${hid}"`;
  }

  const mergedData: Record<string, unknown> = {
    ...(props.data as Record<string, unknown> | undefined),
  };
  for (const [k, val] of Object.entries(mergedData)) {
    if (typeof val === "function") dynAttr = true;
    const v = read(val as string | number | boolean | Accessor<string>);
    if (v === false || v === undefined || v === null) continue;
    attrs += v === true ? ` data-${k}` : ` data-${k}="${esc(String(v))}"`;
  }

  // Tag-specific props join the generic attr path so accessors bind.
  const extra: Record<string, unknown> = { ...(props.attrs as Record<string, unknown> | undefined) };
  if (tag === "input") {
    const inp = props as Record<string, unknown>;
    extra.type = inp.type ?? "text";
    if (inp.placeholder !== undefined) extra.placeholder = inp.placeholder;
    if (inp.disabled !== undefined) extra.disabled = inp.disabled;
    if (inp.value !== undefined) extra.value = inp.value;
  } else if (tag === "textarea") {
    const inp = props as Record<string, unknown>;
    if (inp.placeholder !== undefined) extra.placeholder = inp.placeholder;
    if (inp.disabled !== undefined) extra.disabled = inp.disabled;
    if (inp.rows !== undefined) extra.rows = inp.rows;
  } else if (tag === "img") {
    if (props.src !== undefined) extra.src = props.src;
    if (props.alt !== undefined) extra.alt = props.alt;
  }
  for (const [k, val] of Object.entries(extra)) {
    if (typeof val === "function") dynAttr = true;
    const v = read(val as string | number | boolean | Accessor<string>);
    if (v === false || v === undefined || v === null) continue;
    attrs += v === true ? ` ${k}` : ` ${k}="${esc(String(v))}"`;
  }

  if (props.id) attrs += ` id="${esc(String(props.id))}"`;

  let bindingMarks = "";
  if (dynStyle || dynAttr) {
    const bid = `b${ctx.seq++}`;
    const styleFn = typeof styleProp === "function"
      ? (styleProp as Accessor<Style | Style[]>)
      : () => ((styleProp ?? []) as (Style | Accessor<Style>)[]).flatMap((x) => read(x));
    const animCls = animFn
      ? () => ` ${ctx.sheet.cls({}, animFn() ?? [])}`
      : () => (animProp ? ` ${ctx.sheet.cls({}, animProp as Animation | Animation[])}` : "");
    const idx = ctx.bindings.length;
    ctx.bindings.push({
      sel: `[data-b="${bid}"]`,
      kind: dynStyle ? "style" : "attrs",
      fn: () => {
        if (dynStyle) return { class: classList(ctx, styleFn()) + animCls() };
        const out: Record<string, string | null> = {};
        for (const [k, val] of Object.entries(mergedData)) {
          if (typeof val !== "function") continue;
          const v = (val as Accessor<string | number | boolean>)();
          out[`data-${k}`] = v === false || v === undefined || v === null ? null : String(v);
        }
        for (const [k, val] of Object.entries(extra)) {
          if (typeof val !== "function") continue;
          const v = (val as Accessor<string | number | boolean>)();
          out[k] = v === false || v === undefined || v === null ? null : String(v);
        }
        return out;
      },
      region,
    });
    if (region) ctx.regionOwned.get(region)?.add(idx);
    bindingMarks = ` data-b="${bid}"`;
  }

  const clsAttr = cls ? ` class="${cls.trim()}"` : "";
  if (tag === "img" || tag === "input") {
    return `<${tag}${clsAttr}${attrs}${bindingMarks}/>`;
  }
  const childrenHtml = tag === "textarea"
    ? esc(String(read((props as { value?: string | Accessor<string> }).value ?? "")))
    : compileChild(ctx, props.children as Child, t === "text", region);
  return `<${tag}${clsAttr}${attrs}${bindingMarks}>${childrenHtml}</${tag}>`;
}

function classList(ctx: Ctx, s: Style | Style[]): string {
  return (Array.isArray(s) ? s : [s]).map((x) => ctx.sheet.cls(x)).join(" ");
}

// ── event dispatch ──

const MODS = ["shift", "ctrl", "alt", "meta"];

function toUiEvent(ev: OsrDomEvent): UiEvent {
  const m = ev.m ?? 0;
  return {
    type: ev.t, x: ev.x, y: ev.y, button: ev.b,
    mods: MODS.filter((_, i) => m & (1 << i)),
    key: ev.k, code: ev.c, value: ev.v,
    scrollTop: ev.st, scrollLeft: ev.sl, node: ev.n,
  };
}

// ── public mount ──

export interface DuiPanel {
  readonly handle: UiPanelHandle;
  dispose(): void;
}

/** Most recently mounted panel — components that need layout geometry
 *  (slider tracks, popover anchors) query rects through this. The real
 *  engine answers hit-geometry inside the worker; preview goes async. */
export let activePanel: DuiPanel | null = null;

export interface DuiMountSpec {
  id?: string;
  rect?: { x: number; y: number; w: number; h: number };
  fit?: boolean | { debounceMs?: number };
  scale?: number;
  zoom?: number;
  maxFps?: number;
  smoothWheel?: boolean;
  interactive?: boolean;
  docH?: number; docW?: number;
  z?: number;
}

export function mountDui(ui: HtmlUiContext, root: Child, spec: DuiMountSpec): DuiPanel {
  const sheet = new Sheet();
  const ctx: Ctx = {
    sheet, seq: 0, handlers: new Map(), bindings: [], regionOwned: new Map(),
    effects: [], mounted: false, panel: null,
    flushCss: () => {
      if (!sheet.dirty || !ctx.panel) return;
      ctx.panel.setInnerHtml("#dui-sheet", sheet.css());
    },
  };

  const html = compileChild(ctx, root, false);
  const markup = `<style id="dui-sheet">${sheet.css()}</style><div id="dui-root">${html}</div>`;
  sheet.dirty = false;

  const panel = ui.mount(markup, { rect: { x: 0, y: 0, w: 1, h: 1 }, ...spec });
  ctx.panel = panel;

  // Live bindings → mutation ops.
  let dragOwner: string | null = null;
  const armBinding = (b: Binding): void => {
    if (b.armed) return;
    b.armed = true;
    b.effectIdx = ctx.effects.length;
    ctx.effects.push(effect(() => {
      const v = b.fn();
      const p = ctx.panel;
      if (!p) return;
      if (b.kind === "region") {
        // Dispose bindings the previous compile of this region created,
        // then recompile — compileChild registers new bindings which we
        // arm after the swap.
        const regionId = b.sel.match(/data-r="(b\d+)"/)?.[1];
        const owned = regionId ? ctx.regionOwned.get(regionId) : undefined;
        if (owned) {
          owned.forEach((i) => {
            const ob = ctx.bindings[i];
            if (ob?.effectIdx !== undefined) ctx.effects[ob.effectIdx]();
          });
          owned.clear();
        }
        const inner = compileChild(ctx, v as Child, false, regionId);
        p.setInnerHtml(b.sel, inner);
        ctx.bindings.forEach((nb) => { if (!nb.armed) armBinding(nb); });
        ctx.flushCss();
      } else if (b.kind === "style") {
        const cls = (v as { class: string }).class;
        p.setAttr(b.sel, "class", cls);
      } else {
        const rec = v as Record<string, string | null>;
        p.mutate(Object.entries(rec).map(([name, value]) =>
          value === null
            ? { op: "rattr" as const, sel: b.sel, name }
            : { op: "attr" as const, sel: b.sel, name, value }));
      }
    }));
  };
  ctx.bindings.forEach(armBinding);
  ctx.mounted = true;

  // Event dispatch: data-h → handler map; drag capture routes move/up to
  // the node that took mousedown (pointermove is drag-only in the backend).
  const unEv = panel.onEvent((ev) => {
    const hid = ev.d?.h;
    if (dragOwner && (ev.t === "pointermove" || ev.t === "mouseup")) {
      const h = ctx.handlers.get(dragOwner);
      h?.[ev.t]?.(toUiEvent(ev));
      if (ev.t === "mouseup") dragOwner = null;
      return;
    }
    if (!hid) return;
    const h = ctx.handlers.get(hid);
    if (!h) return;
    if (ev.t === "mousedown" && (h.mousedown || h.pointermove)) dragOwner = hid;
    h[ev.t]?.(toUiEvent(ev));
  });

  const duiPanel: DuiPanel = {
    handle: panel,
    dispose() {
      unEv();
      ctx.effects.forEach((d) => d());
      panel.dispose();
    },
  };
  activePanel = duiPanel;
  return duiPanel;
}

/** Shim factory — mirrors the planned `createDui` module surface. */
export function createDuiPreview(ui: HtmlUiContext) {
  return {
    mount: (root: Child, spec: DuiMountSpec) => mountDui(ui, root, spec),
    ctx: ui,
  };
}
