import { createLogger } from "@downdraft/engine/util/logger";
import { runNativeAppModule } from "@downdraft/platform-native";
import { appModule } from "./app-module";

const log = createLogger();

// DUI Kit — component-kit showcase for the retained-node UI engine
// (docs/adr/0004-retained-ui.md). Runs today through the src/dui preview
// shim over modules/html-ui; becomes the engine's acceptance demo as the
// phase-1 spike lands. run from this directory with `draft dev`.

await runNativeAppModule(appModule, {
  title: "DUI Kit",
  appId: "downdraft-dui-kit",
  closePolicy: "lastWindow",
}).catch((e) => {
  log.error("boot", `fatal: ${e}`);
  process.exit(1);
});
