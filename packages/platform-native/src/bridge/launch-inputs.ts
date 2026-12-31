// ============================================================================
// launch-inputs.ts — classify process arguments as deep links / opened files
//
// OS file associations and URL schemes ultimately arrive as argv entries on
// Linux and Windows (macOS open-events are intentionally out of scope until
// .app packaging exists). The parser is deliberately conservative about
// options but permissive about positional values: real file-open launches
// must not be lost merely because the file was renamed after the shell
// resolved the association.
// ============================================================================

import type { AppLaunchContext, AppLaunchInput } from "@downdraft/engine/app/shared/types";
import { existsSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SCHEME_RE = /^[A-Za-z][A-Za-z0-9+.-]*:/;
// Windows drive paths ("C:\x", "c:/x") match SCHEME_RE as the one-letter
// scheme "c"; treat them as paths before URL classification.
const WINDOWS_DRIVE_RE = /^[A-Za-z]:[\\/]/;
const WINDOWS_UNC_RE = /^\\\\/;

function looksPathLike(raw: string): boolean {
  if (WINDOWS_DRIVE_RE.test(raw) || WINDOWS_UNC_RE.test(raw)) return true;
  if (raw.startsWith("/") || raw.startsWith("./") || raw.startsWith("../") || raw.startsWith("~/")) return true;
  // Association-opened documents virtually always carry an extension. This
  // heuristic intentionally leaves extensionless positional args (feature
  // names, save-slot names, commands) to the app's ordinary argv handling.
  const tail = raw.split(/[\\/]/).pop() ?? raw;
  return /^[^.]+\.[^.\\/]+$/.test(tail);
}

function asFilePath(raw: string, cwd: string): string {
  if (raw.startsWith("file:")) {
    try {
      return fileURLToPath(raw);
    } catch {
      // Fall through to ordinary path resolution — malformed file URLs are
      // still positional input the app may want to report.
    }
  }
  return isAbsolute(raw) || WINDOWS_DRIVE_RE.test(raw) || WINDOWS_UNC_RE.test(raw)
    ? raw
    : resolve(cwd, raw);
}

/** Parse argv in the process-wide convention (`slice(2)` is app input). */
export function parseLaunchInputs(
  argv: readonly string[],
  cwd: string,
  secondInstance = false,
): AppLaunchContext {
  const inputs: AppLaunchInput[] = [];
  let positionalOnly = false;
  argv.slice(2).forEach((raw) => {
    if (!raw) return;
    if (!positionalOnly && raw === "--") {
      positionalOnly = true;
      return;
    }
    if (!positionalOnly && raw.startsWith("-")) return;

    if (!WINDOWS_DRIVE_RE.test(raw) && SCHEME_RE.test(raw)) {
      if (raw.startsWith("file:")) {
        inputs.push({ type: "file", raw, path: asFilePath(raw, cwd) });
      } else {
        const scheme = raw.slice(0, raw.indexOf(":")).toLowerCase();
        inputs.push({ type: "url", raw, url: raw, scheme });
      }
      return;
    }

    // Existing paths are always files. Otherwise use the path-like shape —
    // a just-deleted document from a file-manager launch should still reach
    // the app as the document the user intended to open.
    const path = asFilePath(raw, cwd);
    if (looksPathLike(raw) || existsSync(path)) {
      inputs.push({ type: "file", raw, path });
    }
  });
  return { argv: argv.slice(), cwd, inputs, secondInstance };
}
