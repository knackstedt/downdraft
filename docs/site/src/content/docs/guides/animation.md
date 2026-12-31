---
title: Animation
description: Skeletal animation, state machines, blend trees, and retargeting
---

DownDraft's animation system (`core/src/animation`) covers skeletal animation with layer blending, a state machine with parameterized transitions, 1D/2D blend trees, bone masks, morph targets, animation events, and retargeting (including Mixamo-specific handling). GLTF/GLB skins and clips load through dedicated builders; final bone matrices can be computed on the GPU. Use this guide when animating characters, creatures, or any skinned mesh.

## When to use what

- **`AnimationPlayer`** — the core layer-blending sampler. Always involved.
- **`AnimationStateMachine`** — the standard way to drive a player: named states, parameterized transitions, crossfades. Most apps want this.
- **`SkeletonAnimator`** — an advanced base class wrapping the player with state management, foot IK hooks, normalization matrices, and retargeted-animation registration. Subclass it for full character rigs; the `character` and `stickman` libraries build on this layer.

## Skeletons and clips from GLTF

Skinned assets provide two inputs: the skin (joint hierarchy + inverse bind matrices) and animation channels. Builders convert both:

```typescript
import { buildSkeletonFromGLTF, buildAnimationClipFromGLTF } from "@downdraft/engine";

const skeleton = buildSkeletonFromGLTF(gltfNodes, gltfSkin /* joints + inverseBindMatrices */);
const clip = buildAnimationClipFromGLTF("walk", gltfAnimChannels);
```

A clip is a set of keyframe tracks — one per animated property (`position`/`rotation`/`scale`) per bone — plus optional morph-target tracks. Clips can also be built programmatically by constructing keyframe tracks directly. The `models` library handles the GLTF parsing side; these builders consume its output.

## AnimationPlayer

The player owns a skeleton and a set of weighted animation **layers**:

```typescript
import { AnimationPlayer } from "@downdraft/engine";

const player = new AnimationPlayer(skeleton);

player.play("walk", walkClip, {
  weight: 1.0,
  fadeDuration: 0.2,   // crossfade seconds
  loop: true,
  speed: 1.0,
});

// per tick:
player.update(dt);
const skinMatrices = player.getSkinMatrices(); // Float32Array — feed the skinning pipeline
```

Key behaviors:

- `play(name, clip, options)` starts or replaces a layer; replaying the same layer is a no-op, playing a different clip crossfades other layers out.
- `setWeight(name, weight, fadeDuration?)` rebalances layers over time — the primitive blend trees are built on.
- `stop(name?)` halts one layer or everything.
- `boneMask` (per play call) restricts a layer to part of the skeleton — walk on the lower body, wave on the upper body. Presets in `BoneMaskPreset`: `UPPER_BODY`, `LOWER_BODY`, `LEFT_ARM`, `RIGHT_ARM`, `HEAD`, `HANDS`, `SPINE_ONLY`, `FULL_BODY`; custom masks via `buildCustomBoneMask`/`registerCustomMask`.
- `additive: true` layers apply their delta on top of the base pose instead of overriding it (aim offsets, hit reactions).
- Root motion: the player tracks root-bone displacement — read it with `getRootMotionDelta()` after `update` if your controller consumes root motion rather than in-place movement.

## State machine

`AnimationStateMachine` drives a player through named states with numeric-parameter-conditional transitions:

```typescript
import { AnimationStateMachine } from "@downdraft/engine";

const sm = new AnimationStateMachine(player);

sm.addState("idle", { clip: idleClip });
sm.addState("walk", { clip: walkClip });
sm.addState("run",  { clip: runClip });

sm.addTransition("idle", "walk", {
  duration: 0.2,                                    // crossfade seconds
  conditions: [{ parameter: "speed", op: ">", value: 0.5 }],
});
sm.addTransition("walk", "run", {
  duration: 0.15,
  conditions: [{ parameter: "speed", op: ">", value: 4 }],
});

sm.setInitialState("idle");

// per tick — feed gameplay parameters, then update:
sm.setParameter("speed", currentSpeed);
sm.update(dt);
```

Transition conditions compare numeric parameters with `>`, `<`, `==`, `!=`, `>=`, `<=`; all conditions in a transition must pass. During a transition the machine blends weights between the two states over `duration`.

`exitTime` optionally gates a transition on the source state's normalized clip time (`0` = start, `1` = end). The machine tracks state time using the state's `speed` and `loop` settings; a looping state becomes eligible after `exitTime` on each cycle, while a non-looping state remains eligible once it reaches the gate. `exitTime` is a gate, not a replacement for conditions — when both are present, both must pass:

```typescript
sm.addTransition("attack", "idle", {
  duration: 0.12,
  exitTime: 0.85, // don't leave the attack until the final 15% of the clip
  conditions: [],
});
```

## Blend trees

States don't need a single clip — `blendTree` blends several clips by parameter:

```typescript
sm.addState("locomotion", {
  blendTree: {
    type: "1d",
    parameter: "speed",
    children: [
      { clip: idleClip, threshold: 0 },
      { clip: walkClip, threshold: 2 },
      { clip: runClip,  threshold: 6 },
    ],
  },
});
```

1D trees interpolate along one parameter by threshold; 2D trees (`type: "2d"`, `parameterX`/`parameterY`, children with `position: [x, y]`) blend by planar position — the standard directional-strafing setup. The machine plays the child clips as weighted layers and rebalances them as parameters change.

## Animation events

Clips can carry timestamped events — footstep audio, attack hit windows, particle triggers:

```typescript
import { createAnimationEventTrack } from "@downdraft/engine";

const track = createAnimationEventTrack([
  { time: 0.3, type: "footstep", payload: { foot: "left" } },
]);

player.onEvent("footstep", (ev) => { /* play sound, spawn dust */ });
```

Events fire correctly across looping boundaries (both forward playback and wraparound) and are drained per frame via the player's pending-event queue.

## Morph targets

Morph (blend-shape) tracks are first-class: clips can carry morph-weight tracks alongside bone tracks, and the player accumulates up to `MAX_MORPH_TARGETS` (64) weighted targets per mesh. Helpers: `buildMorphTargetData`, `createMorphTargetTrack`, `sampleMorphWeight`. GPU-side morph application has its own pass (`render/passes/morph-target.ts`).

## Retargeting and Mixamo

Retargeting maps tracks from one skeleton onto another by bone name, with rest-pose correction:

- `buildRetargetMapping(sourceSkeleton, targetSkeleton)` + `retargetClip(clip, mapping)` — the generic path.
- `MixamoRetargeter` — Mixamo-specific convenience wrapping the generic path with cached mappings. It strips the `mixamorig:` bone-name prefix, applies T-pose→A-pose arm correction (configurable angle, default 20°), and caches bone-mapping tables per skeleton pair.

```typescript
import { MixamoRetargeter } from "@downdraft/engine";

const retargeter = new MixamoRetargeter();
const mapping = retargeter.buildMapping(mixamoSkeletonData, characterSkeletonData);
const retargeted = retargetClip(mixamoClip, mapping);
```

If a Mixamo clip animates nothing, diff the bone names first — an unstripped `mixamorig:` prefix is the most common cause (see the skinning entry in [Visual Debugging](/guides/visual-debugging/)).

## Getting bone matrices to the GPU

`player.getSkinMatrices()` produces the final per-bone matrix palette. Two consumption paths exist in the render layer (`render/passes/skinning.ts`):

- **`VertexSkinningPass`** — skinning in the vertex shader: the palette goes into a uniform/storage buffer, vertices are skinned during the geometry pass.
- **`SkinningComputePass`** — a compute pass that skins vertices into a buffer ahead of rasterization, for meshes drawn multiple times per frame (shadow + main + reflections) where re-skinning in every vertex shader wastes bandwidth.

Either way the palette ordering must match the mesh's joint indices, and inverse bind matrices must be applied — the two failure modes behind "exploded spaghetti mesh" skinning bugs. `MAX_BONES` is 256 per skeleton. `packBoneTransforms`/`packBoneTransformsVec4` flatten palettes for upload.

## Integration notes

- Animation sampling is sim-side; the skin matrix palette crosses to the renderer through the app's usual SAB/buffer sync or is recomputed renderer-side for renderer-owned entities. See [SAB Communication](/architecture/sab-communication/).
- Drive `player.update(dt)` / `sm.update(dt)` once per sim tick with the same fixed `dt` as the rest of the simulation — variable-rate sampling makes transition timing nondeterministic.
- The `character` library (`@downdraft/engine/libraries/character`) builds locomotion, customization, and inspector integration on top of this layer; check it before hand-rolling a character rig.

## Further reading

- [Rendering](/guides/rendering/) — skinning passes, materials, and the frame graph
- [Visual Debugging](/guides/visual-debugging/) — the "stretched into spikes" skinning failure atlas entry
- [Module System](/architecture/module-system/) — the character/stickman library wiring pattern
