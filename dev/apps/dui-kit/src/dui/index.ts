// ============================================================================
// dui — the retained-UI authoring facade used by the kit.
//
// Everything exported here is the TARGET api (docs/adr/0004): when
// @downdraft/engine/modules/dui lands, this file re-exports it and
// preview.ts is deleted. Until then `createDui` delegates to the html-ui
// preview shim — same component code, Blitz underneath.
// ============================================================================

export * from "./anim";
export { activePanel, createDuiPreview, mountDui, type DuiMountSpec, type DuiPanel } from "./preview";
export { For, Fragment, Show, type Child, type Component, type VNode } from "./runtime";
export * from "./signals";
export * from "./types";

import type { HtmlUiContext } from "@downdraft/engine/modules/html-ui";
import { createDuiPreview } from "./preview";

/** createDui(uiContext) — target signature mirrors createHtmlUi's module
 *  mount: `dui.mount(<App/>, { fit: true })`. Swap internals when the real
 *  backend exists. */
export function createDui(ui: HtmlUiContext) {
  return createDuiPreview(ui);
}
