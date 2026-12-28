// ============================================================================
// signals.ts — minimal fine-grained reactivity for the dui authoring layer.
//
// signal/computed/effect/batch — Solid-style. On the real engine, bindings
// serialize ops to the retained tree; the preview shim applies them through
// panel mutation ops. Either way app code only ever sees this file.
// ============================================================================

export type Accessor<T> = () => T;
export interface Signal<T> extends Accessor<T> {
  set(v: T | ((prev: T) => T)): void;
  update(fn: (prev: T) => T): void;
}
export type Dispose = () => void;

type Observer = {
  deps: Set<Set<Observer>>;
  run: () => void;
  dead: boolean;
};

let current: Observer | null = null;
const batchQueue = new Set<Observer>();
let batchDepth = 0;

function subscribe(obs: Observer, deps: Set<Observer>): void {
  deps.add(obs);
  obs.deps.add(deps);
}

function cleanup(obs: Observer): void {
  obs.deps.forEach((dep) => dep.delete(obs));
  obs.deps.clear();
}

function schedule(obs: Observer): void {
  if (batchDepth > 0) { batchQueue.add(obs); return; }
  obs.run();
}

export function signal<T>(initial: T): Signal<T> {
  let value = initial;
  const subs = new Set<Observer>();
  const get = (() => {
    if (current && !current.dead) subscribe(current, subs);
    return value;
  }) as Signal<T>;
  get.set = (v) => {
    const next = typeof v === "function" ? (v as (p: T) => T)(value) : v;
    if (Object.is(next, value)) return;
    value = next;
    [...subs].forEach((obs) => schedule(obs));
  };
  get.update = (fn) => get.set(fn);
  return get;
}

export function computed<T>(fn: () => T): Accessor<T> {
  const s = signal<T>(fn());
  effect(() => s.set(fn()));
  return s;
}

export function effect(fn: () => void): Dispose {
  const obs: Observer = { deps: new Set(), run, dead: false };
  function run() {
    if (obs.dead) return;
    cleanup(obs);
    const prev = current;
    current = obs;
    try { fn(); } finally { current = prev; }
  }
  run();
  return () => { obs.dead = true; cleanup(obs); };
}

export function batch(fn: () => void): void {
  batchDepth++;
  try { fn(); } finally {
    if (--batchDepth === 0) {
      const q = [...batchQueue];
      batchQueue.clear();
      q.forEach((obs) => obs.run());
    }
  }
}

/** Read a value without subscribing the enclosing effect. */
export function untrack<T>(fn: () => T): T {
  const prev = current;
  current = null;
  try { return fn(); } finally { current = prev; }
}

/** Resolve a maybe-accessor. */
export function read<T>(v: T | Accessor<T>): T {
  return typeof v === "function" ? (v as Accessor<T>)() : v;
}
