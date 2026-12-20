/** @jsxImportSource ../dui */
// ============================================================================
// input.tsx — TextField, TextArea, NumberField.
//
// Real editable elements: focus-ring transition, invalid state + shake
// keyframes on demand, disabled styling. In preview these compile to
// <input>/<textarea> (caret/clipboard inside the doc); on the engine they
// bind parley PlainEditor nodes.
// ============================================================================

import type { Accessor, Signal } from "../dui";
import { ease, presets, tween } from "../dui/anim";
import { read } from "../dui/signals";
import type { StyleInput } from "../dui/types";
import { Label } from "./primitives";
import { fs, rad, sp, th } from "./theme";

export function TextField(p: {
  value: string | Accessor<string> | Signal<string>;
  onInput?: (v: string) => void;
  onSubmit?: (v: string) => void;
  label?: string;
  placeholder?: string;
  invalid?: boolean | Accessor<boolean>;
  disabled?: boolean | Accessor<boolean>;
  type?: "text" | "password" | "number";
  error?: string;
  style?: StyleInput;
}) {
  const invalid = () => read(p.invalid ?? false);
  const val = () => typeof p.value === "function" ? (p.value as Accessor<string>)() : p.value;
  return (
    <view style={[{ display: "flex", direction: "column", gap: 4 }, p.style ?? {}]}>
      {p.label ? <Label dim>{p.label}</Label> : null}
      <input
        type={p.type ?? "text"}
        value={val}
        placeholder={p.placeholder}
        disabled={p.disabled}
        data={{ invalid: () => invalid(), nav: "input" }}
        animate={() => (invalid() ? tween({ keyframes: presets.shake, dur: 350, ease: ease.standard }) : undefined)}
        style={[
          {
            height: 32, paddingX: sp.sm, radius: rad.sm, outline: "none",
            size: fs.md,
            transition: { props: ["border", "shadow", "bg"], dur: 150, ease: ease.standard },
          },
          () => ({
            bg: th((t) => t.elevated),
            color: th((t) => t.text),
            border: {
              width: 1,
              color: invalid() ? th((t) => t.danger) : th((t) => t.borderStrong),
            },
            focused: {
              border: { width: 1, color: invalid() ? th((t) => t.danger) : th((t) => t.focus) },
              shadow: [{ y: 0, blur: 0, spread: 2, color: invalid() ? th((t) => t.danger) : th((t) => t.focus) }],
            },
            disabled: { opacity: 0.5 },
          }),
        ]}
        onInput={(e) => {
          if (typeof p.value === "function" && "set" in p.value) (p.value as Signal<string>).set(e.value ?? "");
          p.onInput?.(e.value ?? "");
        }}
        onKeyDown={(e) => { if (e.key === "Enter") p.onSubmit?.(e.value ?? val()); }}
      />
      {p.error && invalid() ? <Label style={{ size: 11, color: th((t) => t.danger) }}>{p.error}</Label> : null}
    </view>
  );
}

export function TextArea(p: {
  value: string | Accessor<string>;
  onInput?: (v: string) => void;
  label?: string;
  rows?: number;
  placeholder?: string;
  disabled?: boolean | Accessor<boolean>;
  style?: StyleInput;
}) {
  return (
    <view style={[{ display: "flex", direction: "column", gap: 4 }, p.style ?? {}]}>
      {p.label ? <Label dim>{p.label}</Label> : null}
      <textarea
        rows={p.rows ?? 3}
        value={() => read(p.value)}
        placeholder={p.placeholder}
        disabled={p.disabled}
        style={[
          {
            paddingX: sp.sm, paddingY: sp.sm, radius: rad.sm, outline: "none", size: fs.md,
            transition: { props: ["border", "shadow"], dur: 150 },
          },
          () => ({
            bg: th((t) => t.elevated), color: th((t) => t.text),
            border: { width: 1, color: th((t) => t.borderStrong) },
            focused: { border: { width: 1, color: th((t) => t.focus) },
              shadow: [{ y: 0, blur: 0, spread: 2, color: th((t) => t.focus) }] },
          }),
        ]}
        onInput={(e) => p.onInput?.(e.value ?? "")}
      />
    </view>
  );
}
