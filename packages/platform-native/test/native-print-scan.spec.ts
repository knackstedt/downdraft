// ============================================================================
// native-print-scan.spec.ts — logging-rule enforcement for first-party Rust
//
// Runtime cdylib diagnostics must use downdraft_native_log::dd_log! so the
// JS ABI pump can route them through createLogger(). Clippy also denies the
// print macros in crate roots; this scan is the repository-level regression
// test (it covers crates CI excludes from cargo clippy, notably CEF).
// ============================================================================

import { describe, expect, it } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const repoRoot = join(import.meta.dir, "..", "..", "..");

const RUST_ROOTS = [
  "native-shared/logging/src",
  "packages/platform-native/native-rs/src",
  "packages/platform-native/native-controller/src",
  "packages/platform-native/native-secrets/src",
  "packages/engine/libraries/physics-native/native/src",
  "packages/engine/libraries/blitz-ui/native/src",
  "packages/engine/libraries/blitz-ui/native-osr/src",
  "packages/engine/libraries/audio-kira/native/src",
  "packages/engine/libraries/webui/native-common/src",
  "packages/engine/libraries/webui/native-cef/src",
  "packages/engine/libraries/webui/native-wpe/src",
  "packages/android-shell/src",
  "dev/harnesses/ui-bakeoff/blitz-app/src",
];

// Test-only binaries and true CLI tools may intentionally own stdio; list
// them here with a comment when one is added. No runtime cdylib is exempt.
const EXEMPTIONS = new Set<string>();

function rustFiles(dir: string): string[] {
  const out: string[] = [];
  readdirSync(dir).forEach((entry) => {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) out.push(...rustFiles(path));
    else if (entry.endsWith(".rs")) out.push(path);
  });
  return out;
}

/**
 * Replace comments and string contents with spaces so macro-like text in
 * documentation or literals cannot produce false positives. Newlines are
 * preserved for actionable line numbers.
 */
function stripRustNoise(src: string): string {
  const out = src.split("");
  let i = 0;
  let state: "code" | "line" | "block" | "string" | "raw" = "code";
  let blockDepth = 0;
  let rawHashes = 0;
  const blank = (j: number) => { if (out[j] !== "\n") out[j] = " "; };

  while (i < src.length) {
    const c = src[i];
    const n = src[i + 1];
    if (state === "code") {
      if (c === "/" && n === "/") {
        blank(i); blank(i + 1);
        state = "line"; i += 2; continue;
      }
      if (c === "/" && n === "*") {
        blank(i); blank(i + 1);
        state = "block"; blockDepth = 1; i += 2; continue;
      }
      // Raw strings: r"..." or r#"..."# (any small number of hashes).
      if (c === "r" && (n === '"' || n === "#")) {
        let j = i + 1;
        let hashes = 0;
        while (src[j] === "#") { hashes++; j++; }
        if (src[j] === '"') {
          for (let k = i; k <= j; k++) blank(k);
          state = "raw"; rawHashes = hashes; i = j + 1; continue;
        }
      }
      // Rust lifetimes also use apostrophes and have no closing delimiter,
      // so char literals are deliberately left in place: a single scalar can
      // never contain the macro/stdio text this scan is looking for.
      if (c === '"') { blank(i); state = "string"; i++; continue; }
      i++; continue;
    }
    if (state === "line") {
      if (c === "\n") state = "code";
      else blank(i);
      i++; continue;
    }
    if (state === "block") {
      blank(i);
      if (c === "/" && n === "*") { blank(i + 1); blockDepth++; i += 2; continue; }
      if (c === "*" && n === "/") {
        blank(i + 1); blockDepth--; i += 2;
        if (blockDepth === 0) state = "code";
        continue;
      }
      i++; continue;
    }
    if (state === "string") {
      blank(i);
      if (c === "\\") { blank(i + 1); i += 2; continue; }
      if (c === '"') state = "code";
      i++; continue;
    }
    // raw string: close is a quote followed by exactly the opening hash count.
    blank(i);
    if (c === '"' && src.slice(i + 1, i + 1 + rawHashes) === "#".repeat(rawHashes)) {
      for (let k = 0; k < rawHashes; k++) blank(i + 1 + k);
      i += 1 + rawHashes;
      state = "code";
      continue;
    }
    i++;
  }
  return out.join("");
}

function lineNumber(source: string, offset: number): number {
  let line = 1;
  for (let i = 0; i < offset; i++) if (source[i] === "\n") line++;
  return line;
}

function scanViolations(source: string, label: string): string[] {
  const violations: string[] = [];
  const stripped = stripRustNoise(source);
  const patterns: Array<[RegExp, string]> = [
    [/\b(?:print|println|eprint|eprintln)\s*!/g, "direct print macro"],
    [/Stdio\s*::\s*inherit/g, "subprocess inherits stdio"],
    [/std\s*::\s*io\s*::\s*std(?:out|err)/g, "direct std::io stdout/stderr"],
  ];
  patterns.forEach(([pattern, message]) => {
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(stripped)) !== null) {
      violations.push(`${label}:${lineNumber(stripped, match.index)}: ${message}`);
    }
  });
  return violations.sort();
}

describe("first-party Rust logging enforcement", () => {
  it("runtime crates do not write stdout/stderr directly", () => {
    const violations: string[] = [];
    RUST_ROOTS.forEach((root) => {
      rustFiles(join(repoRoot, root)).forEach((file) => {
        const rel = relative(repoRoot, file);
        if (EXEMPTIONS.has(rel)) return;
        violations.push(...scanViolations(readFileSync(file, "utf8"), rel));
      });
    });
    expect(violations).toEqual([]);
  });

  it("scanner sees real macros but ignores comments and strings", () => {
    const source = [
      "// println!(\"comment\");",
      "/* eprintln!(\"block\"); */",
      "const A: &'static str = \"println!(\\\"literal\\\")\";",
      "const B: &str = r#\"eprintln!(\\\"raw\\\")\"#;",
      "fn bad() {",
      "  println!(\"real\");",
      "}",
    ].join("\n");
    expect(scanViolations(source, "synthetic")).toEqual([
      "synthetic:6: direct print macro",
    ]);
  });
});
