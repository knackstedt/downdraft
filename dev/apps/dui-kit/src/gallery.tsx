/** @jsxImportSource ./dui */
// ============================================================================
// gallery.tsx — the kit showcase: sidebar nav + a section per component
// family, with live state driving every demo.
// ============================================================================

import type { Child } from "./dui";
import { For, Show } from "./dui";
import { dur, ease, frames, presets, tween } from "./dui/anim";
import { batch, computed, signal } from "./dui/signals";
import {
    Accordion, Badge, Button, Card, Checkbox, Code, Col, ContextMenu, Divider, Dropdown,
    Heading, IconButton, Label, ListView, Modal, Panel, Popover, Progress, PulseDot,
    RadioGroup, Row, Segmented, Skeleton, Slider, Spacer, Spinner, Stepper, Switch,
    Tabs, TextArea, TextField, Toasts, Tooltip, elev, fs, rad, setTheme, sp, th,
    type ListItem, type Toast,
} from "./kit";

// ── demo state ──

const page = signal(0);
const PAGES = ["Buttons", "Controls", "Inputs", "Sliders", "Progress", "Pickers", "Overlays", "Motion", "Lists", "Theme"];

const toasts = signal<Toast[]>([]);
let toastSeq = 0;
function toast(kind: Toast["kind"], text: string, ms = 3800): void {
  const t = { id: ++toastSeq, kind, text };
  toasts.update((a) => [...a, t]);
  setTimeout(() => toasts.update((a) => a.filter((x) => x.id !== t.id)), ms);
}

const modalOpen = signal(false);
const popOpen = signal(false);
const ctxMenu = signal<{ x: number; y: number } | null>(null);

const btnLoading = signal(false);
const btnToggled = signal(false);
const chk = signal(true);
const sw = signal(false);
const radio = signal(1);
const seg = signal(0);
const tab = signal(0);
const step = signal(7);
const slider1 = signal(42);
const slider2 = signal(60);
const field = signal("");
const fieldInvalid = signal(false);
const fieldErr = signal("");
const prog = signal(25);
const drop = signal(2);
const listSel = signal<number | string | null>(null);
const listItems = signal<ListItem[]>([
  { id: 1, label: "Inbox", detail: "12", icon: "▤" },
  { id: 2, label: "Starred", detail: "4", icon: "★" },
  { id: 3, label: "Sent", detail: "57", icon: "▶" },
  { id: 4, label: "Drafts", detail: "2", icon: "✎" },
]);
let itemSeq = 4;

// motion playground
const ballX = signal(20);
const ballPrev = signal(20);
const ballSpin = signal(false);
const dropOpen = computed(() => drop() >= 0);

// progress driver
setInterval(() => prog.update((v) => (v >= 100 ? 0 : v + 1)), 120);

// raster stats readout — polls the host's __ddUiStats table (fine-grained
// text bindings update just these spans).
const stats = signal("—");
setInterval(() => {
  const s = (globalThis as { __ddUiStats?: Record<string, { paintMs: number; resolveMs: number; frames: number }> }).__ddUiStats;
  if (!s) return;
  const e = Object.values(s)[0];
  if (e) stats.set(`${e.frames} frames · resolve ${e.resolveMs.toFixed(1)}ms · paint ${e.paintMs.toFixed(1)}ms`);
}, 1000);

// ── gallery shell ──

export function Gallery() {
  return (
    <view style={[
      { display: "flex", direction: "column", width: "100%", height: "100%", position: "relative" },
      () => ({ bg: th((t) => t.bg), color: th((t) => t.text), font: "sans-serif" }),
    ]}>
      {/* top bar */}
      <view style={[
        { display: "flex", direction: "row", align: "center", gap: sp.sm, paddingX: sp.lg, height: 44 },
        () => ({ bg: th((t) => t.surface), borderBottom: { width: 1, color: th((t) => t.border) } }),
      ]}>
        <PulseDot />
        <text style={[{ size: fs.lg, weight: "bold" }, () => ({ color: th((t) => t.text) })]}>dui kit</text>
        <Badge kind="accent">preview</Badge>
        <Spacer />
        <Label dim style={{ size: fs.xs }}>{() => stats()}</Label>
        <Divider vertical />
        <IconButton glyph="☀" toggled={() => th((t) => t.name) === "light"} onPress={() => setTheme(th((t) => t.name) === "dark" ? "light" : "dark")} />
      </view>

      <view style={{ display: "flex", direction: "row", grow: 1, minHeight: 0 }}>
        {/* sidebar */}
        <view style={[
          { width: 170, display: "flex", direction: "column", padding: sp.sm, gap: 2 },
          () => ({ bg: th((t) => t.surface), borderRight: { width: 1, color: th((t) => t.border) } }),
        ]}>
          <For each={PAGES}>{(name, i) => (
            <view
              data={{ selected: () => page() === i, nav: "page" }}
              style={[
                { paddingX: sp.md, paddingY: 7, radius: rad.sm, cursor: "default", userSelect: "none",
                  transition: { props: "all", dur: dur.fast } },
                () => ({
                  color: page() === i ? th((t) => t.accentText) : th((t) => t.textDim),
                  bg: page() === i ? th((t) => t.accent) : "transparent",
                  hover: { bg: page() === i ? th((t) => t.accent) : th((t) => t.elevated) },
                }),
              ]}
              onClick={() => page.set(i)}
            >
              <text style={{ size: fs.md, weight: "medium", color: "inherit" }}>{name}</text>
            </view>
          )}</For>
          <Spacer />
          <Label dim style={{ size: 10 }}>Blitz preview — engine target: docs/adr/0004</Label>
        </view>

        {/* content */}
        <scroll style={{ grow: 1, padding: sp.xl }}>
          <view style={{ display: "flex", direction: "column", gap: sp.xl, maxWidth: 780, paddingBottom: 80 }}>
            {() => SECTIONS[page()]?.()}
          </view>
        </scroll>
      </view>

      {/* overlay layers */}
      <Show when={modalOpen}>
        <Modal open={modalOpen} onClose={() => modalOpen.set(false)} title="Example modal">
          <Label>This is the Modal component — scrim fades in, card scales up with an
            emphasized ease. Close runs the exit keyframe, then unmounts.</Label>
          <Label dim>Buttons below are real kit Buttons — click events route through
            the handler registry, not data-action strings.</Label>
        </Modal>
      </Show>
      <Toasts toasts={toasts} onDismiss={(id) => toasts.update((a) => a.filter((t) => t.id !== id))} />
      <Show when={() => ctxMenu() !== null}>
        <view style={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0, z: 49 }}
          onClick={() => ctxMenu.set(null)}>
          <ContextMenu
            x={() => ctxMenu()?.x ?? 0} y={() => ctxMenu()?.y ?? 0}
            items={[
              { label: "Copy", action: () => toast("info", "Copied!") },
              { label: "Paste", action: () => toast("info", "Pasted!") },
              { label: "Inspect element", action: () => toast("warn", "devtools go here") },
            ]}
            onClose={() => ctxMenu.set(null)}
          />
        </view>
      </Show>
    </view>
  );
}

// ── sections ──

const SECTIONS: Record<number, () => Child> = {
  0: ButtonsSection,
  1: ControlsSection,
  2: InputsSection,
  3: SlidersSection,
  4: ProgressSection,
  5: PickersSection,
  6: OverlaysSection,
  7: MotionSection,
  8: ListsSection,
  9: ThemeSection,
};

function ButtonsSection() {
  return (
    <Col gap={sp.xl}>
      <Heading level={1}>Buttons</Heading>
      <Panel title="Kinds + states" note="hover lift, press squash, focus ring, disabled fade — all transitions on variants">
        <Row gap={sp.sm}>
          <Button onPress={() => toast("info", "normal pressed")}>Normal</Button>
          <Button kind="accent" onPress={() => toast("good", "accent pressed")}>Accent</Button>
          <Button kind="danger" onPress={() => toast("danger", "danger pressed")}>Danger</Button>
          <Button kind="ghost" onPress={() => toast("info", "ghost pressed")}>Ghost</Button>
          <Button disabled>Disabled</Button>
        </Row>
        <Row gap={sp.sm}>
          <Button size="sm" kind="accent">Small</Button>
          <Button size="md" kind="accent">Medium</Button>
          <Button size="lg" kind="accent">Large</Button>
        </Row>
        <Row gap={sp.sm}>
          <Button toggled={btnToggled} onPress={() => btnToggled.update((v) => !v)}>
            {() => (btnToggled() ? "Toggled on" : "Toggle me")}
          </Button>
          <Button kind="accent" loading={btnLoading} onPress={() => {
            btnLoading.set(true);
            setTimeout(() => { btnLoading.set(false); toast("good", "done"); }, 1800);
          }}>
            {() => (btnLoading() ? "Working…" : "Load (spinner swap)")}
          </Button>
          <IconButton glyph="⚙" onPress={() => toast("info", "icon button")} />
          <IconButton glyph="★" toggled={btnToggled} onPress={() => btnToggled.update((v) => !v)} />
        </Row>
      </Panel>
      <Panel title="Toolbar" note="composed from primitives — no dedicated widget needed">
        <Row gap={sp.xs} style={() => ({ bg: th((t) => t.elevated), padding: 4, radius: rad.sm, alignSelf: "start" as const })}>
          <IconButton glyph="◀" onPress={() => toast("info", "back")} />
          <IconButton glyph="▶" onPress={() => toast("info", "fwd")} />
          <Divider vertical />
          <Button kind="ghost" size="sm">Edit</Button>
          <Button kind="ghost" size="sm">Share</Button>
          <Divider vertical />
          <Badge kind="warn">beta</Badge>
        </Row>
      </Panel>
    </Col>
  );
}

function ControlsSection() {
  return (
    <Col gap={sp.xl}>
      <Heading level={1}>Controls</Heading>
      <Panel title="Checkbox / Switch / Radio" note="checked-variant transitions — attr flip drives the animation">
        <Row gap={sp.xxl} style={{ alignSelf: "start" }}>
          <Col gap={sp.sm}>
            <Checkbox checked={chk} onChange={chk.set} label="checkbox — reactive" />
            <Checkbox checked={false} label="static off" />
            <Checkbox checked={true} disabled label="disabled" />
            <Switch checked={sw} onChange={sw.set} label="switch — spring thumb" />
          </Col>
          <Col gap={sp.sm}>
            <RadioGroup options={["Alpha", "Beta", "Gamma"]} selected={radio} onChange={radio.set} />
          </Col>
        </Row>
      </Panel>
      <Panel title="Segmented / Tabs / Stepper" note="sliding indicator + underline — position transitions on selection">
        <Segmented options={["Day", "Week", "Month", "Year"]} selected={seg} onChange={seg.set} />
        <Tabs tabs={["Overview", "Specs", "Reviews"]} selected={tab} onChange={tab.set} />
        <Row gap={sp.md}>
          <Label dim>Stepper:</Label>
          <Stepper value={step} onChange={step.set} min={0} max={10} />
          <Label>{() => `value: ${step()}`}</Label>
        </Row>
      </Panel>
    </Col>
  );
}

function InputsSection() {
  return (
    <Col gap={sp.xl}>
      <Heading level={1}>Inputs</Heading>
      <Panel title="Text field" note="focus ring transition; Enter validates — invalid shakes via animation class replay">
        <TextField
          label="Name"
          placeholder="type + press Enter"
          value={field}
          invalid={fieldInvalid}
          error={fieldErr() ? fieldErr() : undefined}
          onSubmit={(v) => {
            if (v.length < 3) { fieldInvalid.set(true); fieldErr.set("needs ≥ 3 chars"); }
            else { fieldInvalid.set(false); toast("good", `submitted "${v}"`); }
          }}
          onInput={() => fieldInvalid.set(false)}
        />
        <Row gap={sp.lg}>
          <TextField label="Password" type="password" placeholder="hunter2" value="hunter2" style={{ width: 220 }} />
          <TextField label="Disabled" value="can't touch this" disabled style={{ width: 220 }} />
        </Row>
      </Panel>
      <Panel title="Text area">
        <TextArea label="Notes" rows={4} value="Multi-line editing surface — caret, selection, and clipboard run inside the doc today; PlainEditor nodes on the engine." />
      </Panel>
    </Col>
  );
}

function SlidersSection() {
  return (
    <Col gap={sp.xl}>
      <Heading level={1}>Sliders</Heading>
      <Panel title="Slider" note="drag capture + live fill/thumb; hover and grab grow the thumb">
        <Slider label="Volume" value={slider1} onChange={(v) => slider1.set(v)} showValue />
        <Slider label="Stepped (×10)" value={slider2} onChange={(v) => slider2.set(v)} step={10} showValue />
        <Slider label="Disabled" value={30} disabled />
        <Label dim>{() => `volume ${slider1()} · stepped ${slider2()}`}</Label>
      </Panel>
    </Col>
  );
}

function ProgressSection() {
  return (
    <Col gap={sp.xl}>
      <Heading level={1}>Progress</Heading>
      <Panel title="Determinate / indeterminate" note="value bar transitions width each tick; indeterminate slides on keyframes">
        <Progress value={prog} kind="accent" showValue />
        <Progress value={55} kind="good" />
        <Progress value={78} kind="warn" />
        <Progress kind="accent" />
        <Row gap={sp.lg}>
          <Spinner size={14} /><Spinner size={20} /><Spinner size={28} />
          <Label dim>border-ring spinner, 3 sizes</Label>
        </Row>
        <Row gap={sp.lg}>
          <PulseDot /><Label>live</Label>
          <PulseDot color={() => th((t) => t.warn)} /><Label>degraded</Label>
        </Row>
      </Panel>
      <Panel title="Skeleton" note="shimmer sweep over placeholder blocks">
        <Skeleton lines={3} h={14} />
      </Panel>
    </Col>
  );
}

function PickersSection() {
  return (
    <Col gap={sp.xl}>
      <Heading level={1}>Pickers</Heading>
      <Panel title="Dropdown" note="menu enters with scaleY+fade keyframes, chevron rotates on open">
        <Dropdown options={["Mercury", "Venus", "Earth", "Mars", "Jupiter"]} selected={drop} onChange={(i) => { drop.set(i); toast("info", `selected ${i}`); }} />
        <Label dim>{() => `planet index ${drop()}${dropOpen() ? " (signal-derived)" : ""}`}</Label>
      </Panel>
      <Panel title="Context menu" note="right-click anywhere in this panel — menu opens at the pointer">
        <view
          style={[
            { height: 90, radius: rad.md, display: "flex", align: "center", justify: "center",
              border: { width: 1, style: "dashed", color: "gray" }, transition: { props: "all", dur: dur.fast } },
            () => ({ bg: th((t) => t.elevated), border: { width: 1, style: "dashed", color: th((t) => t.borderStrong) }, color: th((t) => t.textDim) }),
          ]}
          onContextMenu={(e) => ctxMenu.set({ x: e.x ?? 0, y: e.y ?? 0 })}
        >
          <text style={{ color: "inherit", size: fs.sm }}>right-click me</text>
        </view>
      </Panel>
    </Col>
  );
}

function OverlaysSection() {
  return (
    <Col gap={sp.xl}>
      <Heading level={1}>Overlays</Heading>
      <Panel title="Modal / Tooltip / Popover / Toast" note="enter keyframes today; exit anims emulated with a closing phase">
        <Row gap={sp.sm}>
          <Button kind="accent" onPress={() => modalOpen.set(true)}>Open modal</Button>
          <Tooltip text="delayed fade on parent hover"><Button>Hover me</Button></Tooltip>
          <view style={{ position: "relative" }}>
            <Button onPress={() => popOpen.set(!popOpen())}>Popover</Button>
            <Show when={popOpen}>
              <Popover open={popOpen} style={{ minWidth: 220 }}>
                <Label>Anchored popover card — scale-in from its corner origin.</Label>
                <Row gap={sp.sm} style={{ marginTop: sp.sm }}>
                  <Button size="sm" kind="accent" onPress={() => popOpen.set(false)}>Got it</Button>
                </Row>
              </Popover>
            </Show>
          </view>
        </Row>
        <Row gap={sp.sm}>
          <Button kind="ghost" onPress={() => toast("info", "informational toast")}>Info toast</Button>
          <Button kind="ghost" onPress={() => toast("good", "saved successfully")}>Good toast</Button>
          <Button kind="ghost" onPress={() => toast("warn", "looks suspicious")}>Warn toast</Button>
          <Button kind="ghost" onPress={() => toast("danger", "that went badly")}>Danger toast</Button>
        </Row>
      </Panel>
      <Panel title="Accordion" note="bounded max-height slide; the engine animates real layout height">
        <Accordion title="What's inside?" open>
          <Label>An accordion body — any subtree can live here. The caret rotates with a spring ease.</Label>
          <Skeleton lines={2} h={10} />
        </Accordion>
        <Accordion title="Second section">
          <Label>Another collapsible region with its own state.</Label>
        </Accordion>
      </Panel>
    </Col>
  );
}

function MotionSection() {
  const targets = [20, 140, 320, 140, 20];
  let idx = 0;
  const advance = () => {
    idx = (idx + 1) % targets.length;
    batch(() => { ballPrev.set(ballX()); ballX.set(targets[idx]); });
  };
  return (
    <Col gap={sp.xl}>
      <Heading level={1}>Motion</Heading>
      <Panel title="Computed keyframes" note="each target builds a new keyframe pair → class swap replays; engine: spring op on the node">
        <view style={[{ position: "relative", height: 110, radius: rad.md, overflow: "hidden" },
          () => ({ bg: th((t) => t.elevated), border: { width: 1, color: th((t) => t.border) } })]}>
          <view
            animate={() => tween({
              keyframes: frames(`ball${ballX()}`, [
                [0, { transform: `translateX(${ballPrev()}px)` }],
                [1, { transform: `translateX(${ballX()}px)` }],
              ]),
              dur: 600, ease: ease.springSoft, fill: "forwards",
            })}
            style={[
              { position: "absolute", top: 30, left: 0, width: 44, height: 44, radius: 22, cursor: "default" },
              () => ({ bg: th((t) => t.accent), shadow: th((t) => elev[2](t)) }),
            ]}
            onClick={advance}
          />
          <Label dim style={{ position: "absolute", bottom: 8, left: 10, size: 10 }}>click the ball — springs to the next mark</Label>
        </view>
        <Row gap={sp.sm}>
          <Button size="sm" onPress={advance}>Advance</Button>
          <Button size="sm" kind="ghost" onPress={() => { ballPrev.set(ballX()); ballX.set(20); }}>Reset</Button>
          <Button size="sm" toggled={ballSpin} onPress={() => ballSpin.update((v) => !v)}>
            {() => (ballSpin() ? "Stop spin" : "Spin forever")}
          </Button>
        </Row>
      </Panel>
      <Panel title="Enter / exit semantics" note="Show-gated node: enter keyframes play on mount; exit emulated today">
        <EphemeralDemo />
      </Panel>
    </Col>
  );
}

function EphemeralDemo() {
  const on = signal(false);
  return (
    <Row gap={sp.lg}>
      <Button size="sm" toggled={on} onPress={() => on.update((v) => !v)}>
        {() => (on() ? "Hide" : "Show")}
      </Button>
      <Show when={on}>
        <view
          animate={[
            tween({ keyframes: presets.scaleIn, dur: dur.normal, ease: ease.emphasized }),
            tween({ keyframes: presets.pulse, dur: 2000, delay: 400, iterations: "infinite" }),
          ]}
          style={[
            { paddingX: sp.md, paddingY: sp.sm, radius: rad.md },
            () => ({ bg: th((t) => t.good), color: "#fff" }),
          ]}
        >
          <text style={{ size: fs.sm, weight: "medium", color: "inherit" }}>
            I scale in on mount, then pulse forever — two composed animations
          </text>
        </view>
      </Show>
    </Row>
  );
}

function ListsSection() {
  return (
    <Col gap={sp.xl}>
      <Heading level={1}>Lists</Heading>
      <Panel title="List view" note="rows animate in on insert; hover/selected/pressed variants">
        <ListView
          items={listItems}
          selected={listSel}
          onSelect={(it) => { listSel.set(it.id); toast("info", `selected ${it.label}`); }}
        />
        <Row gap={sp.sm}>
          <Button size="sm" onPress={() => {
            const id = ++itemSeq;
            listItems.update((a) => [...a, { id, label: `New folder ${id}`, detail: "0", icon: "▸" }]);
          }}>Add row</Button>
          <Button size="sm" kind="ghost" onPress={() => listItems.update((a) => a.slice(0, -1))}>Remove last</Button>
          <Button size="sm" kind="ghost" onPress={() => listItems.update((a) => [...a].reverse())}>Reverse</Button>
        </Row>
      </Panel>
      <Panel title="Cards" note="hover lifts (transform+shadow transition), press sinks">
        <Row gap={sp.md} style={{ alignSelf: "stretch" }}>
          <Card style={{ grow: 1 }} onPress={() => toast("info", "card A")}>
            <Heading level={3}>Card A</Heading>
            <Label dim>Hover lifts me.</Label>
            <Progress value={64} kind="good" />
          </Card>
          <Card style={{ grow: 1 }} onPress={() => toast("info", "card B")}>
            <Heading level={3}>Card B</Heading>
            <Label dim>Press sinks me.</Label>
            <Skeleton h={10} />
          </Card>
        </Row>
      </Panel>
    </Col>
  );
}

function ThemeSection() {
  return (
    <Col gap={sp.xl}>
      <Heading level={1}>Theme</Heading>
      <Panel title="Live theme switch" note="every component reads theme() in style accessors — one signal re-styles the tree">
        <Row gap={sp.sm}>
          <Button kind="accent" onPress={() => setTheme("dark")}>Dark</Button>
          <Button onPress={() => setTheme("light")}>Light</Button>
          <Badge kind="accent">{() => th((t) => t.name)}</Badge>
        </Row>
        <Row gap={sp.sm}>
          {(["accent", "good", "warn", "danger"] as const).map((k) => (
            <Badge kind={k}>{k}</Badge>
          ))}
        </Row>
        <Label dim>Tokens: bg/surface/elevated/border/text/dim/faint/accent/danger/warn/good/focus/selection/shadow/scroll</Label>
      </Panel>
      <Panel title="Style capability map">
        <Code>{`layout: flex row/col, gap, padding, margin, min/max, aspect, absolute, z, overflow
visual: bg solid+linear/radial gradients, per-side borders, corner radii, shadow list,
        opacity, transform+origin, cursor, pointer-events, outline
text:   family, size, weight, italic, align, line-height, letter-spacing, decoration,
        max-lines clamp, text-shadow, user-select
states: hover pressed focused disabled checked selected open invalid
motion: transition (per-prop dur/ease/delay), keyframe animations, accessor-retriggered
        class swaps; springs/keyframe ops + compositor layers on the engine
react:  signals → fine-grained bindings (text, style-class, attrs, Show/For regions)`}</Code>
      </Panel>
    </Col>
  );
}
