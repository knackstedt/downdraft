// ============================================================================
// Game-world toolkit — standardized 3D sandbox-world systems.
//
// This library packages the reusable pieces of a physics sandbox world:
// destructible/deformable props, physical material presets, contained liquid
// volumes + splash waves, powder/liquid pourables, portals, and a flexible
// host-authoritative multiplayer session layer. Systems are adapter-driven:
// games provide physics/render/app glue, while the toolkit owns shared state,
// gameplay rules, codecs, math, and reusable GPU passes.
// ============================================================================

export * from "./types";
export * from "./physics-materials";
export * from "./impact-system";
export * from "./mesh-deform";
export * from "./prop-deform-fx";
export * from "./debris-fx";
export * from "./wave-grid";
export * from "./liquids";
export * from "./pool-geometry";
export * from "./hazard-system";
export * from "./liquid-fx";
export * from "./trails";
export * from "./trail-system";
export * from "./trail-fx";
export * from "./portals";
export * from "./portal-fx";
export * from "./portal-prop-system";
export * from "./session-protocol";
export * from "./session-codec";
export * from "./session-host";
export * from "./session-client";
export * from "./session-identity";
export * from "./net-sim";
export * from "./library";
