// ============================================================================
// app-module.ts — DUI Kit gallery host.
//
// Mounts the component-kit gallery through the dui facade. Today that's the
// preview shim over modules/html-ui (createHtmlUi + markup compile); when
// modules/dui lands, createDui swaps backends and this file barely changes.
// ============================================================================

import { AppRenderer } from "@downdraft/engine";
import { createAppMcp, jsonResult, type AppContext, type AppModule } from "@downdraft/engine/app/main";
import { createHtmlUi } from "@downdraft/engine/modules/html-ui";
import { createDui } from "./dui";
import { Gallery } from "./gallery";
import { statsSnapshot } from "./state";

export const appModule: AppModule = {
  // 2D, zero viewports, damage-driven — idles at ~0 GPU with a static UI.
  renderer: (canvas) => {
    const r = new AppRenderer(canvas, {
      mode: "2d",
      damageOnly: true,
      clearColor: { r: 0.06, g: 0.06, b: 0.08, a: 1 },
    });
    r.setViewportCount(0);
    return r;
  },

  onReady(ctx: AppContext) {
    ctx.renderer.useRendererModule?.(
      createHtmlUi({
        zoomKeys: true,
        build(ui) {
          const dui = createDui(ui);
          dui.mount(Gallery(), {
            id: "dui-kit",
            fit: true,
            smoothWheel: true,
          });
        },
      }),
    );
  },

  mcp: (ctx) =>
    createAppMcp({
      appId: "downdraft-dui-kit",
      surface: () => ctx.surface,
      tools: [
        {
          def: {
            name: "kit_stats",
            description: "Raster/layout stats snapshot for the gallery doc.",
            inputSchema: { type: "object", properties: {} },
          },
          handler: () => jsonResult(statsSnapshot()),
        },
      ],
    }),
};
