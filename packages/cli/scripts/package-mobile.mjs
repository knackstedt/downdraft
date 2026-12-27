// ============================================================================
// package-mobile.mjs — package an app's native entry into an Android APK.
//
//   bun packages/cli/scripts/package-mobile.mjs [--abi=arm64-v8a|x86_64|all]
//     [--mode=dev|prod] [--app-id=<id>] [--app-name=<name>] [--version=<v>]
//     [--min-sdk=30] [--install] [--launch] [--mcp] <entry.ts> <out.apk>
//
// Produces a genuinely native APK — no WebView, no Capacitor:
//   lib/<abi>/libdowndraft_android.so   shell (winit loop + shim ABI exports)
//   lib/<abi>/libnode.so              embedded Node (packages/node-mobile)
//   lib/<abi>/libdowndraft_*.so       optional engine cdylibs
//   assets/bundle/index.js            ESM entry shim
//   assets/bundle/<repo-rel>/*.mjs    bundled app + worker modules
//   assets/bundle/node_modules/koffi (+ @koromix/koffi-android-*)  FFI
//   assets/bundle/dd-assets/          ?url/new URL/import.meta.glob payloads
//   assets/bundle/manifest.txt        extraction manifest for the shell
//
// Runtime contract (must match packages/android-shell/src/lib.rs):
//   shell extracts assets/bundle/ → internalDataPath/bundle/, sets
//   DOWNDRAFT_BUNDLE_DIR to that dir, then node::Start("index.js").
//   import.meta.dir/.url rewrites resolve under $DOWNDRAFT_BUNDLE_DIR/
//   dd-assets/…; Worker() spawns resolve real extracted files.
//
// APK assembly uses Android build-tools directly (javac/d8 → aapt2 → zip
// jniLibs+classes.dex → zipalign → apksigner debug sign) — no Gradle is
// required. The tiny dex'd shell layer owns Android IME focus/input; the
// engine, winit event loop, wgpu stack, and embedded libnode remain native.
// packages/android-shell/gradle/ is the equivalent Android Studio skeleton.
//
// Mirrors the bundling rules in package-native.mjs — keep the regexes and
// rewrite semantics in sync.
// ============================================================================

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
    copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync,
    readdirSync, renameSync, statSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { engineConditions } from "./engine-source.mjs";
import { resolveNpmLibDir } from "./native-lib-fetch.mjs";

// ── args ──

const argv = process.argv.slice(2);
const flagValue = (name) =>
  argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
const abiArg = flagValue("abi") ?? "arm64-v8a";
const modeArg = flagValue("mode") ?? "prod";
const doInstall = argv.includes("--install") || argv.includes("--launch");
const doLaunch = argv.includes("--launch");
const retainMcp = argv.includes("--mcp");
// Apps bundled for the shell run under libnode, where `import.meta.env` is
// undefined — replace the Vite-ism statically so app code can use it.
const modeDefines = {
  "import.meta.env.DEV": modeArg === "dev" ? "true" : "false",
  "import.meta.env.PROD": modeArg === "dev" ? "false" : "true",
  "import.meta.env.MODE": JSON.stringify(modeArg),
  ...(retainMcp ? {} : { __DD_MCP_STRIP__: "true" }),
};
const minSdkFlag = flagValue("min-sdk") ?? "30";
// --node-flavor=lite selects build/dist/android-lite/<abi>/libnode.so
// (NODEJS_MOBILE_FLAVOR=lite from build-android.mjs: no intl/inspector/
// sqlite/amaro — ~20MB smaller binary, slightly lower PSS).
const nodeFlavor = flagValue("node-flavor") ?? "full";
// Optional engine cdylibs stage only when the bundle references their soname
// ("downdraft_<lib>" token). --libs= forces inclusion, --exclude-libs=
// forces exclusion (pair with --env=DOWNDRAFT_NO_CONTROLLER=1 so nothing tries
// to dlopen a lib that isn't shipped).
const forceLibs = (flagValue("libs") ?? "").split(",").map((s) => s.trim()).filter(Boolean);
const excludeLibs = (flagValue("exclude-libs") ?? "").split(",").map((s) => s.trim()).filter(Boolean);
// Packaged .so's are stripped by default (debug info never maps — pure APK
// size). --no-strip keeps symbols for on-device native debugging.
const doStrip = !argv.includes("--no-strip");
// --webui=wpe stages the heavyweight web-UI backend: libdowndraft_webui_wpe
// (via the crate loop below) PLUS the vendored wpe-android AAR runtime —
// its jniLibs, dex'd WKRuntime bootstrap classes, WPE process service
// declarations, and AssetManager payload (gio modules, injected bundles).
const webuiBackend = flagValue("webui") ?? "none";
if (!["none", "wpe", "auto"].includes(webuiBackend)) {
  console.error(`[package-mobile] --webui=${webuiBackend} unsupported on android (wpe|none|auto)`);
  process.exit(1);
}
const wpeAndroid = webuiBackend !== "none";
// Debug/bisect override: replace the Application class the manifest names
// (e.g. --wpe-app-class=com.downdraft.stub.App to keep WPE packaged but
// inert until native code loads it). Anything other than the default
// compiles a generated no-op Application into the dex.
const wpeAppClass = flagValue("wpe-app-class") ?? "org.wpewebkit.WPEApplication";
// The wpe-android AAR declares minSdk 31 — clamp up when it's staged.
const minSdk = wpeAndroid && Number(minSdkFlag) < 31 ? "31" : minSdkFlag;
// --env KEY=VALUE (repeatable) → dd-env.txt in the bundle; the shell
// setenv()s each before node::Start so process.env sees them.
const envPairs = argv.filter((a) => a.startsWith("--env=")).map((a) => a.slice(6));
const positional = argv.filter((a) => !a.startsWith("--"));
const [entry, outfileArg] = positional;
if (!entry || !outfileArg) {
  console.error("usage: bun package-mobile.mjs [--abi=...] [--mode=...] [--app-id=...] [--app-name=...] [--version=...] [--icon=png] [--min-sdk=...] [--node-flavor=full|lite] [--libs=a,b] [--exclude-libs=a,b] [--no-strip] [--keystore=path --keystore-pass=pass --keystore-alias=name --key-pass=pass] [--env KEY=VAL]... [--install|--launch] [--mcp] <entry.ts> <out.apk>");
  process.exit(1);
}

const ABIS = { "arm64-v8a": "aarch64-linux-android", "x86_64": "x86_64-linux-android" };
const KOFFI_PKGS = { "arm64-v8a": "@koromix/koffi-android-arm64", "x86_64": "@koromix/koffi-android-x64" };
const abis = abiArg === "all" ? Object.keys(ABIS) : abiArg.split(",").map((s) => s.trim());
for (const a of abis.values()) {
  if (!ABIS[a]) throw new Error(`unknown --abi "${a}" — expected: ${Object.keys(ABIS).join(", ")}, all`);
}

const repoRoot = process.cwd();
const engineConds = engineConditions(argv, resolve(entry));
const scriptDir = dirname(fileURLToPath(import.meta.url));
const monorepoRoot = resolve(scriptDir, "../../..");
const appDir = dirname(dirname(resolve(entry)));
// In the engine checkout package-mobile can rebuild and read the scattered
// crate dist/ trees directly. In a published @downdraft/cli install those
// paths do not exist; Android artifacts then come from the lockstep npm
// binary packages (fetched manually because npm os/cpu filtering never
// selects android packages on a desktop host).
const monorepoTree = existsSync(join(monorepoRoot, "scripts/build-native.mjs")) &&
  existsSync(join(monorepoRoot, "packages/android-shell"));
const cliVersion = JSON.parse(readFileSync(join(scriptDir, "..", "package.json"), "utf-8")).version ?? null;
const artifactCacheRoot = join(appDir, "node_modules", ".cache");

// Branding: flags → app package.json → defaults.
let pkg = {};
try { pkg = JSON.parse(readFileSync(join(appDir, "package.json"), "utf-8")); } catch { /* standalone */ }
const titleize = (s) => String(s).replace(/-/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
// Android package ids must be dot-separated Java identifiers — hyphens are
// rejected by aapt2 ("not a valid Android package name").
const sanitizeAppId = (id) =>
  id.split(".").map((seg) => {
    let s = seg.replace(/[^a-zA-Z0-9_]/g, "_");
    if (!/^[a-zA-Z_]/.test(s)) s = "_" + s;
    return s;
  }).join(".");
const rawAppId = flagValue("app-id") ?? pkg.build?.appId ?? `com.downdraft.${basename(appDir).replace(/[^a-zA-Z0-9]/g, "")}`;
const appId = sanitizeAppId(rawAppId);
if (appId !== rawAppId) console.warn(`[package-mobile] app-id "${rawAppId}" sanitized → "${appId}"`);
const appName = flagValue("app-name") ?? pkg.productName ?? pkg.build?.productName ?? titleize(pkg.name ?? basename(appDir));
const versionName = flagValue("version") ?? pkg.version ?? "0.0.1";
const verParts = (versionName.match(/\d+/g) ?? ["0"]).map(Number);
const versionCode = Math.max(1, (verParts[0] ?? 0) * 10000 + (verParts[1] ?? 0) * 100 + (verParts[2] ?? 0));

const DEFAULT_ICON = fileURLToPath(new URL("./default-icon.png", import.meta.url));
function resolveIcon() {
  const explicit = flagValue("icon") ?? pkg.build?.icon;
  const candidates = [
    explicit ? resolve(appDir, explicit) : null,
    join(appDir, "assets/icon.png"),
    join(appDir, "icon.png"),
  ].filter(Boolean);
  return candidates.find((p) => existsSync(p)) ?? (existsSync(DEFAULT_ICON) ? DEFAULT_ICON : null);
}
const iconPath = resolveIcon();

// ── Android SDK / build-tools discovery ──

const sdkRoot =
  process.env.ANDROID_HOME ?? process.env.ANDROID_SDK_ROOT ??
  join(process.env.HOME ?? "", "Android/Sdk");
if (!existsSync(sdkRoot)) throw new Error("Android SDK not found — set ANDROID_HOME");
const btRoot = join(sdkRoot, "build-tools");
const btVer = readdirSync(btRoot).sort().pop();
const bt = join(btRoot, btVer);
const platformDir = readdirSync(join(sdkRoot, "platforms")).sort().pop();
const androidJar = join(sdkRoot, "platforms", platformDir, "android.jar");
for (const tool of ["aapt2", "zipalign", "apksigner"].values()) {
  if (!existsSync(join(bt, tool))) throw new Error(`missing build-tool ${tool} in ${bt}`);
}
const adb = join(sdkRoot, "platform-tools", "adb");

const run = (cmd, args, opts = {}) => {
  const r = spawnSync(cmd, args, { stdio: "inherit", ...opts });
  if (r.status !== 0) throw new Error(`${cmd} ${args[0]}… failed (exit ${r.status})`);
  return r;
};

// ── Bundle (mirrors package-native.mjs rules; paths rebase to the
//    extracted bundle dir via DOWNDRAFT_BUNDLE_DIR) ──

const QUERY_RE = /\?(raw|url|json)$/;
const WORKER_RE = /new\s+Worker\(\s*new\s+URL\(\s*["'`]([^"'`]+)["'`]\s*,\s*import\.meta\.url\s*\)/g;
// Rewrite variant — additionally consumes new URL's closing paren so the
// Worker's own arg list (options object, close paren) stays balanced.
const WORKER_URL_RE = /new\s+Worker\(\s*new\s+URL\(\s*["'`]([^"'`]+)["'`]\s*,\s*import\.meta\.url\s*\)\s*(?:\.href|\.toString\(\s*\))?\s*/g;
const ASSET_URL_RE = /new\s+URL\(\s*["'`]([^"'`]+)["'`]\s*,\s*import\.meta\.url\s*\)/g;
const IMPORT_META = /(?:\(\s*import\.meta\s+as\s+any\s*\)|import\.meta(?:\s+as\s+any)?)/;
const GLOB_RE = new RegExp(IMPORT_META.source + String.raw`\.glob\(\s*(["'\`])([^"'\`]+)\1`, "g");
// Full eager call — captured so module globs can be expanded into static
// imports at package time. The FS glob shim returns file:// URLs only;
// an eager module glob's side effects (e.g. registerTest()) can never
// run through it — the modules must be bundled and evaluated.
const GLOB_EAGER_RE = new RegExp(
  IMPORT_META.source + String.raw`\.glob\(\s*(["'\`])([^"'\`]+)\1\s*,\s*(\{[^)]*\beager\s*:\s*true[^)]*\})\s*\)`, "g");
const STAGE_GLOB_RE = new RegExp(
  `(?:${IMPORT_META.source}\\.glob|_glob|globAssets)\\(\\s*(["'\`])([^"'\`]+)\\1|createGlob\\([^)]*\\)\\(\\s*(["'\`])([^"'\`]+)\\3`, "g");
const STAGE_READ_RE = new RegExp(
  String.raw`(?:resolve|join)\(\s*(?:__dirname|${IMPORT_META.source}\.(?:dir|dirname|url))\s*,\s*(["'\`])([^"'\`]+)\1`, "g");
const META_DIR_RE = new RegExp(IMPORT_META.source + String.raw`\.(?:dir|dirname)\b`, "g");
const META_URL_RE = new RegExp(IMPORT_META.source + String.raw`\.url\b`, "g");
const REQUIRE_GLOB_RE = /require\(\s*["'`]@downdraft\/engine\/platform\/glob-polyfill["'`]\s*\)/g;
const GLOB_CALLEE_RE = new RegExp(IMPORT_META.source + String.raw`\.glob`);
// globAssets(pattern, import.meta, opts?) — the meta OBJECT escapes the
// META_DIR_RE/META_URL_RE token rewrites (its .dir/.url are read inside
// the engine helper); the real import.meta points into the bundle tree,
// not dd-assets, so every asset glob would miss. The meta argument is
// swapped for a synthetic object bound to the module's staged dir.
const GLOB_ASSETS_META_RE = new RegExp(
  `\\bglobAssets\\(\\s*(["'\`][^"'\`]*["'\`])\\s*,\\s*${IMPORT_META.source}(\\s*,)?`, "g");
const SCRIPT_EXT_RE = /\.(ts|tsx|js|jsx|mts|cts|cjs)$/i; // .mjs staged as an asset (execArgv loaders)
const DYN_IMPORT_RE = /import\(\s*([a-zA-Z_$][\w$]*)\s*\)/g;

function escapeRe(s) { return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"); }

function resolveSpec(spec, importer) {
  try {
    return spec.startsWith(".") || spec.startsWith("/")
      ? resolve(dirname(importer), spec)
      : Bun.resolveSync(spec, dirname(importer));
  } catch { return null; }
}

/** Repo-relative bundle path for a module, with .mjs extension. Bun's
 *  `[dir]` naming escapes out-of-root `..` segments as `_.._` — the staged
 *  tree contains `_.._/_.._/packages/...`, so emit the same encoding or
 *  spawned Worker paths resolve outside the extracted bundle. */
function bundlePath(absPath) {
  return relative(repoRoot, absPath).replace(/\\/g, "/").replace(/\.[jt]sx?$/, ".mjs")
    .split("/").map((s) => (s === ".." ? "_.._" : s)).join("/");
}

// ESM entry shim shared by the bundle-tree runtimes (node/deno). The
// compile-cache prelude MUST run before the dynamic import so the whole
// module graph is covered — a static import would hoist past it.
// enableCompileCache is feature-detected (node >= 22.8 API; absent on older
// node and deno) and never throws, but the import itself is guarded for
// runtimes without node:module. No directory argument: the default
// ($TMPDIR/node-compile-cache or NODE_COMPILE_CACHE) is version-keyed and
// self-limiting — the first launch after boot pays full compile, later
// launches skip it. NODE_DISABLE_COMPILE_CACHE=1 is the kill switch.
function entryShim(entryRel) {
  return `try {
  const { enableCompileCache } = await import("node:module");
  enableCompileCache?.();
} catch { /* runtime without compile-cache support — best effort */ }
await import("./${entryRel}");
`;
}

function assetRel(absPath) {
  const rel = relative(repoRoot, absPath).replace(/\\/g, "/");
  if (!rel.startsWith("..")) return rel;
  const h = createHash("sha1").update(dirname(absPath)).digest("hex").slice(0, 8);
  return `external/${h}/${basename(absPath)}`;
}

function walkDir(dir, results = []) {
  let entries;
  try { entries = readdirSync(dir); } catch { return results; }
  for (const e of entries.values()) {
    const full = `${dir}/${e}`;
    let st;
    try { st = statSync(full); } catch { continue; }
    if (st.isDirectory()) walkDir(full, results);
    else results.push(full);
  }
  return results;
}

// Mirrors globToRegex in packages/engine/core/src/platform/glob-polyfill.ts
// — keep in sync.
function globToRegex(pattern) {
  const regex = pattern
    .replace(/[.+^$()|[\]\\]/g, "\\$&")
    .replace(/\*\*\//g, "\x00")
    .replace(/\*\*/g, "\x01")
    .replace(/\*/g, "[^/]*")
    .replace(/\{([^}]+)\}/g, (_, group) => `(${group.replace(/,/g, "|")})`)
    .replace(/\x00/g, "(?:.*/)?")
    .replace(/\x01/g, ".*");
  return new RegExp(`^${regex}$`, "i");
}

/** Expand an import.meta.glob pattern against the real FS at package time. */
function expandGlob(fromDir, pattern) {
  const rootParts = [];
  for (const p of pattern.split("/")) {
    if (p.includes("*") || p.includes("{")) break;
    rootParts.push(p);
  }
  const searchDir = resolve(fromDir, ...rootParts);
  if (!existsSync(searchDir) || !statSync(searchDir).isDirectory()) return [];
  const matchRegex = globToRegex(pattern.replace(/^\.\//, ""));
  return walkDir(searchDir)
    .map((f) => relative(fromDir, f).replace(/\\/g, "/"))
    .filter((rel) => matchRegex.test(rel) || matchRegex.test(`./${rel}`))
    .sort();
}

const workerEntries = new Set();
const dynImports = new Map();
const assetFiles = new Set();

const makePlugin = (collectWorkers) => ({
  name: "downdraft-mobile-build",
  setup(build) {
    const resolveImport = (spec, importer) => {
      const base = spec.startsWith(".") || spec.startsWith("/")
        ? resolve(dirname(importer), spec)
        : Bun.resolveSync(spec, dirname(importer));
      return existsSync(base) ? base : (existsSync(`${base}.ts`) ? `${base}.ts` : base);
    };
    build.onResolve({ filter: /\?(raw|url|json)$/ }, (args) => {
      const clean = args.path.replace(QUERY_RE, "");
      const kind = args.path.match(QUERY_RE)[1];
      const resolved = resolveImport(clean, args.importer);
      if (resolved.endsWith(".ts")) return { path: resolved };
      return { path: resolved, namespace: `dd-${kind}` };
    });
    build.onLoad({ filter: /.*/, namespace: "dd-raw" }, (args) => ({
      contents: `export default ${JSON.stringify(readFileSync(args.path, "utf-8"))};`,
      loader: "js",
    }));
    build.onLoad({ filter: /.*/, namespace: "dd-json" }, (args) => ({
      contents: `export default ${JSON.stringify(JSON.parse(readFileSync(args.path, "utf-8")))};`,
      loader: "js",
    }));
    build.onLoad({ filter: /.*/, namespace: "dd-url" }, (args) => {
      assetFiles.add(args.path);
      if (collectWorkers) {
        return { contents: `export default ${JSON.stringify(args.path)};`, loader: "js" };
      }
      const rel = assetRel(args.path);
      return {
        contents:
          `import { pathToFileURL as __ddP2F } from "node:url";` +
          `export default __ddP2F(process.env.DOWNDRAFT_BUNDLE_DIR + "/dd-assets/" + ${JSON.stringify(rel)}).href;`,
        loader: "js",
      };
    });
    ["wgsl", "glsl"].forEach((ext) => {
      build.onResolve({ filter: new RegExp(`\\.${ext}$`) }, (args) => {
        const resolved = resolveImport(args.path, args.importer);
        if (resolved.endsWith(".ts")) return { path: resolved };
        return { path: resolved, namespace: "dd-raw" };
      });
    });
    build.onResolve({ filter: /\.css$/ }, (args) => {
      if (args.path.startsWith("dd-css:")) {
        return { path: args.path.slice("dd-css:".length), namespace: "dd-css" };
      }
      let path;
      try { path = resolveImport(args.path, args.importer); }
      catch { path = resolve(dirname(args.importer), args.path); }
      return { path, namespace: "dd-css" };
    });
    build.onLoad({ filter: /.*/, namespace: "dd-css" }, () => ({
      contents: `export default "";`, loader: "js",
    }));
    build.onLoad({ filter: /\.[jt]sx?$/ }, (args) => {
      const src = readFileSync(args.path, "utf-8");
      const modDir = dirname(args.path);
      const modRel = assetRel(args.path);
      const modBase = basename(modRel).replace(/\.[jt]sx?$/, ".js");
      const stagedDir = dirname(modRel);

      for (const m of src.matchAll(WORKER_RE)) {
        const p = resolve(modDir, m[1]);
        if (existsSync(p)) workerEntries.add(p);
      }
      for (const m of src.matchAll(ASSET_URL_RE)) {
        // Scripts are bundled; .mjs loaders (worker-bootstrap, wgsl-loader)
        // are spawned via execArgv and must exist as real files — stage them.
        if (SCRIPT_EXT_RE.test(m[1])) continue;
        const p = resolve(modDir, m[1]);
        if (existsSync(p) && statSync(p).isFile()) assetFiles.add(p);
      }
      for (const m of src.matchAll(DYN_IMPORT_RE)) {
        const ident = m[1];
        const bind = src.match(new RegExp("(?:const|let|var)\\s+" + escapeRe(ident) + "\\s*=\\s*([\"'`])([^\"'`]+)\\1"));
        if (!bind) continue;
        const spec = bind[2];
        if (!spec || spec.startsWith("node:") || spec.startsWith("bun:")) continue;
        const abs = resolveSpec(spec, args.path);
        if (!abs || !existsSync(abs)) continue;
        workerEntries.add(abs);
        dynImports.set(`${args.path}:${ident}`, { ident, spec, abs });
      }
      for (const m of src.matchAll(STAGE_READ_RE)) {
        if (SCRIPT_EXT_RE.test(m[2])) continue;
        const p = resolve(modDir, m[2]);
        if (existsSync(p) && statSync(p).isFile()) assetFiles.add(p);
      }
      for (const m of src.matchAll(STAGE_GLOB_RE)) {
        const pattern = m[2] ?? m[4];
        if (!pattern) continue;
        const rootParts = [];
        for (const p of pattern.split("/")) {
          if (p.includes("*") || p.includes("{")) break;
          rootParts.push(p);
        }
        const searchDir = resolve(modDir, ...rootParts);
        if (existsSync(searchDir) && statSync(searchDir).isDirectory()) {
          for (const f of walkDir(searchDir)) assetFiles.add(f);
        }
      }

      const loader = { ts: "ts", tsx: "tsx", js: "js", jsx: "jsx", mts: "ts" }[args.path.split(".").pop()] || "ts";
      let needsGlob = false;

      // 0. Eager module globs (no `query:`) → static imports generated
      //    at package time. The FS glob shim returns file:// URLs — it
      //    can't execute module side effects — so an eager glob's
      //    registrations (registerTest(), etc.) must run inside the
      //    bundle. Runs in the scan pass too so the worker fixpoint
      //    reaches workers declared by eagerly-globbed modules. Eager
      //    globs WITH `query:` resolve to asset payloads — the FS
      //      shim's file:// URLs are already the right value shape.
      const eagerDecls = [];
      let eagerSeq = 0;
      let out = src.replace(GLOB_EAGER_RE, (m, _q, pattern, opts) => {
        if (/\bquery\s*:/.test(opts)) {
          needsGlob = true;
          return m.replace(GLOB_CALLEE_RE, "__ddGlob");
        }
        const spec = /\bimport\s*:\s*["']([A-Za-z_$][\w$]*)["']/.exec(opts)?.[1];
        const name = `__ddEager${eagerSeq++}`;
        const entries = expandGlob(modDir, pattern).map((f, i) => {
          const rel = f.startsWith(".") ? f : "./" + f;
          const ident = `${name}$${i}`;
          eagerDecls.push(`import * as ${ident} from ${JSON.stringify(rel)};`);
          return `${JSON.stringify(rel)}: ${spec ? `${ident}.${spec}` : ident}`;
        });
        eagerDecls.push(`const ${name} = {${entries.length ? "\n  " + entries.join(",\n  ") + ",\n" : ""}};`);
        console.log(`  eager glob ${pattern} → ${entries.length} module(s) [${relative(repoRoot, args.path)}]`);
        return name;
      });
      const prologue = eagerDecls.length ? eagerDecls.join("\n") + "\n" : "";

      if (collectWorkers) return prologue ? { contents: prologue + out, loader } : undefined;

      // 1. Worker URLs → absolute path inside the extracted bundle
      //    (worker_threads needs a real file on disk). WORKER_URL_RE eats
      //    new URL's close paren so a trailing `, { type: "module" })`
      //    remains Worker's second argument.
      out = out.replace(WORKER_URL_RE, (m, spec) => {
        const rel = bundlePath(resolve(modDir, spec));
        return `new Worker(process.env.DOWNDRAFT_BUNDLE_DIR + "/${rel}"`;
      });
      // 1.5 new URL("<asset>", import.meta.url) → absolute file URL into the
      //     staged dd-assets tree. assetRel() gives the TARGET's own staged
      //     dir — resolving the spec textually against __ddModUrl breaks when
      //     the target lives under a different hashed dir (repo-external
      //     sources stage at external/<sha1(dir)>/, so "../ffi/x.mjs" would
      //     escape into external/ffi/).
      out = out.replace(ASSET_URL_RE, (m, spec) => {
        const p = resolve(modDir, spec);
        if (!existsSync(p)) return m;
        return `new URL("file://" + process.env.DOWNDRAFT_BUNDLE_DIR + "/dd-assets/" + ${JSON.stringify(assetRel(p))})`;
      });
      // 2. Variable-specifier dynamic imports → bundled module path.
      for (const m of out.matchAll(DYN_IMPORT_RE)) {
        const ident = m[1];
        const info = dynImports.get(`${args.path}:${ident}`);
        if (!info) continue;
        const decl = new RegExp("((?:const|let|var)\\s+" + escapeRe(ident) + "\\s*=\\s*)([\"'`])" + escapeRe(info.spec) + "\\2");
        out = out.replace(decl, `$1$2@@DD_BUNDLE@@/${bundlePath(info.abs)}$2`);
      }
      // 3. import.meta.glob → createGlob bound to the staged dir.
      out = out.replace(GLOB_RE, (m) => { needsGlob = true; return m.replace(GLOB_CALLEE_RE, "__ddGlob"); });
      if (REQUIRE_GLOB_RE.test(out)) {
        needsGlob = true;
        out = out.replace(REQUIRE_GLOB_RE, "({ createGlob: __ddCreateGlob })");
      }
      // 3c. globAssets(pattern, import.meta, ...) — bind the meta object to
      // the staged dir so caller-relative globs resolve under dd-assets.
      out = out.replace(GLOB_ASSETS_META_RE, (m, p1, comma) => {
        needsGlob = true;
        return `globAssets(${p1}, { dir: __ddModDir, url: __ddModUrl, glob: __ddGlob }${comma ?? ""}`;
      });
      // 4. import.meta.dir/.url/__dirname → module's staged dir under
      //    dd-assets (real FS after extraction).
      const metaOut = out
        .replace(META_DIR_RE, "__ddModDir")
        .replace(META_URL_RE, "__ddModUrl")
        .replace(/(?<![.\w$])__dirname\b/g, "__ddModDir");
      if (metaOut !== out || needsGlob) {
        out =
          `import { dirname as __ddDirname } from "node:path";\n` +
          `import { pathToFileURL as __ddP2F } from "node:url";\n` +
          `const __ddModDir = process.env.DOWNDRAFT_BUNDLE_DIR + "/dd-assets/" + ${JSON.stringify(stagedDir === "." ? "" : stagedDir + "/")}.replace(/\\/$/, "");\n` +
          `const __ddModUrl = __ddP2F(__ddModDir + "/" + ${JSON.stringify(modBase)}).href;\n` +
          (needsGlob
            ? `import { createGlob as __ddCreateGlob } from "@downdraft/engine/platform/glob-polyfill";\n` +
              // Lazy — eager construction runs at module-init time and can
              // hit a TDZ on consts declared later in the same module
              // (glob-polyfill.ts itself matches REQUIRE_GLOB_RE via a
              // comment).
              `const __ddGlob = (p, o) => __ddCreateGlob(__ddModDir)(p, o);\n`
            : "") +
          metaOut;
      }
      // @@DD_BUNDLE@@ sentinel → env path (post meta rewrite so META_URL
      // doesn't touch it).
      out = out.replaceAll("@@DD_BUNDLE@@", `" + process.env.DOWNDRAFT_BUNDLE_DIR + "`);
      if (prologue) out = prologue + out;
      return out === src ? undefined : { contents: out, loader };
    });
  },
});

const stageRoot = mkdtempSync(join(tmpdir(), "dd-android-"));
const bundleDir = join(stageRoot, "assets", "bundle");
mkdirSync(bundleDir, { recursive: true });

// Pass 1: discover worker entrypoints to a fixpoint.
const scanOutdir = mkdtempSync(join(tmpdir(), "dd-scan-"));
let prevCount = -1;
while (workerEntries.size !== prevCount) {
  prevCount = workerEntries.size;
  const scan = await Bun.build({
    entrypoints: [resolve(entry), ...workerEntries],
    target: "node",
    conditions: engineConds,
    plugins: [makePlugin(true)],
    splitting: false,
    sourcemap: "none",
    minify: false,
    define: modeDefines,
    outdir: scanOutdir,
  });
  if (!scan.success) {
    scan.logs.forEach((msg) => { console.error(msg); });
    process.exit(1);
  }
}

const entrypoints = [resolve(entry), ...workerEntries];
if (workerEntries.size) {
  console.log(`workers: ${[...workerEntries].map((p) => p.split("/").pop()).join(", ")}`);
}

const build = await Bun.build({
  entrypoints,
  // No `compile` — libnode executes the extracted ESM files.
  target: "node",
  root: repoRoot,
  conditions: engineConds,
  naming: { entry: "[dir]/[name].mjs" },
  plugins: [makePlugin(false)],
  splitting: false,
  sourcemap: "none",
  minify: modeArg === "prod",
  define: modeDefines,
  external: ["koffi", "bun:ffi", "bun:test", "bun"],
  outdir: bundleDir,
});
if (!build.success) {
  build.logs.forEach((msg) => { console.error(msg); });
  process.exit(1);
}

// Entry shim: the shell always runs bundle/index.js (CJS-safe dynamic
// import — no type:module package.json needed for the .mjs outputs).
const entryRel = bundlePath(resolve(entry));
writeFileSync(join(bundleDir, "index.js"), entryShim(entryRel));
writeFileSync(join(bundleDir, "package.json"), JSON.stringify({ type: "module" }) + "\n");

// ── node_modules: koffi + the ABI-matched @koromix/koffi-android-* prebuild ──

const { createRequire } = await import("node:module");
const appRequire = createRequire(resolve(entry));
// koffi's exports map doesn't expose ./package.json — resolve the entry.
let koffiRoot = null;
try { koffiRoot = dirname(appRequire.resolve("koffi")); } catch { /* not resolvable */ }
if (!koffiRoot) {
  console.warn("[package-mobile] koffi not resolvable — FFI will fail at runtime");
} else {
  const nm = join(bundleDir, "node_modules");
  cpSync(koffiRoot, join(nm, "koffi"), { recursive: true });
  const koffiVer = JSON.parse(readFileSync(join(koffiRoot, "package.json"), "utf-8")).version;
  for (const abi of abis.values()) {
    const pkgName = KOFFI_PKGS[abi];
    // The @koromix prebuild pkgs carry no importable entry — probe the dir
    // beside koffi (same layout koffi's loader expects), else fetch npm.
    let src = join(dirname(koffiRoot), pkgName);
    if (!existsSync(join(src, "package.json"))) src = null;
    if (!src) {
      const fetched = await fetchKoffiPrebuild(pkgName, koffiVer);
      src = fetched;
    }
    if (!src) {
      console.warn(`[package-mobile] ${pkgName}@${koffiVer} unavailable — FFI will fail on ${abi}`);
      continue;
    }
    cpSync(src, join(nm, "@koromix", basename(pkgName)), { recursive: true });
  }
}

/** Fetch @koromix/koffi-android-<abi>@<ver> from the npm registry → temp dir. */
async function fetchKoffiPrebuild(pkgName, ver) {
  try {
    const meta = await (await fetch(
      `https://registry.npmjs.org/${pkgName.replace("/", "%2F")}`)).json();
    const tarball = meta?.versions?.[ver]?.dist?.tarball ?? meta?.versions?.[meta["dist-tags"]?.latest]?.dist?.tarball;
    if (!tarball) return null;
    const dir = mkdtempSync(join(tmpdir(), "dd-koffi-"));
    const tgz = join(dir, "pkg.tgz");
    writeFileSync(tgz, Buffer.from(await (await fetch(tarball)).arrayBuffer()));
    run("tar", ["-xzf", tgz, "-C", dir]);
    return join(dir, "package");
  } catch (e) {
    console.warn(`[package-mobile] koffi prebuild fetch failed: ${e?.message ?? e}`);
    return null;
  }
}

// Follow relative imports inside staged script assets — execArgv loader
// files (wgsl-loader.mjs, worker-bootstrap.mjs) are staged raw, not
// bundled, so their own module deps never enter the graph otherwise.
{
  const ASSET_IMPORT_RE = /(?:from|import|register)\s*\(?\s*(["'`])(\.[^"'`]+)\1/g;
  let grew = true;
  while (grew) {
    grew = false;
    for (const f of [...assetFiles].values()) {
      if (!/\.(mjs|cjs|js)$/.test(f)) continue;
      let src;
      try { src = readFileSync(f, "utf-8"); } catch { continue; }
      for (const m of src.matchAll(ASSET_IMPORT_RE)) {
        const p = resolve(dirname(f), m[2]);
        if (existsSync(p) && statSync(p).isFile() && !assetFiles.has(p)) {
          assetFiles.add(p);
          grew = true;
        }
      }
    }
  }
}

// ── dd-assets staging ──

const assetRoot = join(bundleDir, "dd-assets");
let stagedAssets = 0;
for (const f of assetFiles.values()) {
  const dest = join(assetRoot, assetRel(f));
  mkdirSync(dirname(dest), { recursive: true });
  copyFileSync(f, dest);
  stagedAssets++;
}

// dd-env.txt — optional process env for the JS thread (debug probes like
// DD_BENCH_TEST; Android has no launch-env channel).
if (envPairs.length) {
  for (const p of envPairs.values()) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*=/.test(p)) {
      throw new Error(`--env "${p}" must be KEY=VALUE (KEY: [A-Za-z_][A-Za-z0-9_]*)`);
    }
  }
  writeFileSync(join(bundleDir, "dd-env.txt"), envPairs.join("\n") + "\n");
}

// App-native addons — convention: <app>/native/dist/android-<arch>/*.node
// are napi modules the app built itself. .node files aren't jniLibs (the OS
// only installs lib*.so), so they ride inside the extracted bundle instead:
// the shell unpacks them to a real path under DOWNDRAFT_BUNDLE_DIR/native/
// and require()/process.dlopen resolves napi_* against the RTLD_GLOBAL
// libnode (the -Wl,-z,global link flag exists for exactly this).
// Staged BEFORE manifest.txt so the extractor's file list covers them.
// (.so siblings are handled per-ABI in the native-libs section below.)
{
  let staged = 0;
  for (const abi of abis.values()) {
    const platDir = join(appDir, "native", "dist",
      `android-${abi.startsWith("arm64") ? "arm64" : "x64"}`);
    if (!existsSync(platDir)) continue;
    const dest = join(bundleDir, "native", `android-${abi.startsWith("arm64") ? "arm64" : "x64"}`);
    for (const f of readdirSync(platDir)) {
      if (!f.endsWith(".node")) continue;
      mkdirSync(dest, { recursive: true });
      copyFileSync(join(platDir, f), join(dest, f));
      staged++;
    }
  }
  if (staged) console.log(`[package-mobile] staged ${staged} app-native addon(s) into bundle/native/`);
}

// libnode.so — node-mobile build tree or npm platform package. Resolved
// BEFORE build-native/artifact staging because the ICU data lives beside it.
// --node-flavor=<f> looks in dist/android-<f>/ first. Published npm artifacts
// are full-flavor only; lite remains a local node-mobile build option.
const libnodeCache = new Map();
function resolveLibnode(abi) {
  const cached = libnodeCache.get(abi);
  if (cached) return cached;
  const promise = (async () => {
    const arch = abi.startsWith("arm64") ? "arm64" : "x64";
    const pkgName = `@downdraft/native-mobile-android-${arch}`;
    const libnodeCandidates = [
      nodeFlavor !== "full"
        ? join(monorepoRoot, `packages/node-mobile/build/dist/android-${nodeFlavor}`, abi, "libnode.so")
        : null,
      join(monorepoRoot, "packages/node-mobile/build/dist/android", abi, "libnode.so"),
      join(monorepoRoot, `packages/native-mobile-android-${arch}/lib/libnode.so`),
    ].filter(Boolean);
    let libnode = libnodeCandidates.find(existsSync);
    const pkgCandidates = [];
    try {
      pkgCandidates.push(join(dirname(appRequire.resolve(`${pkgName}/package.json`)), "lib"));
    } catch { /* absent */ }
    if (!libnode) {
      const hit = pkgCandidates.map((d) => join(d, "libnode.so")).find(existsSync);
      if (hit) libnode = hit;
    }
    if (!libnode && nodeFlavor === "full") {
      const libDir = await resolveNpmLibDir(pkgName, `mobile-android-${arch}`,
        pkgCandidates, artifactCacheRoot, cliVersion);
      if (libDir) libnode = join(libDir, "libnode.so");
    }
    if (!libnode || !existsSync(libnode)) {
      const flavorNote = nodeFlavor === "full"
        ? `or make ${pkgName}@${cliVersion} reachable on npm`
        : "non-full flavors must be built locally";
      throw new Error(`libnode.so for ${abi} not found — build via packages/node-mobile/scripts/build-android.mjs ${flavorNote}`);
    }
    return libnode;
  })();
  libnodeCache.set(abi, promise);
  return promise;
}

// Android engine artifacts (shell + optional cdylibs) are flat lib/ dirs in
// @downdraft/native-android-<arch>. npm never installs them as host optional
// deps (os=android), so resolve an explicitly installed copy first and then
// fetch the lockstep tarball into the app's cache.
async function resolveAndroidArtifactDir(abi) {
  const arch = abi.startsWith("arm64") ? "arm64" : "x64";
  const platKey = `android-${arch}`;
  const pkgName = `@downdraft/native-${platKey}`;
  const candidates = [join(monorepoRoot, "packages", `native-${platKey}`, "lib")];
  try {
    candidates.push(join(dirname(appRequire.resolve(`${pkgName}/package.json`)), "lib"));
  } catch { /* absent */ }
  return resolveNpmLibDir(pkgName, platKey, candidates, artifactCacheRoot, cliVersion);
}

function resolveWpeAndroidVendor() {
  const candidates = [
    join(monorepoRoot, "packages/engine/libraries/webui/vendor/wpe-android"),
  ];
  try {
    const engineRoot = dirname(appRequire.resolve("@downdraft/engine/package.json"));
    candidates.push(join(engineRoot, "libraries/webui/vendor/wpe-android"));
  } catch { /* engine package absent */ }
  return candidates.find((d) => existsSync(join(d, "classes.jar"))) ?? null;
}

function requireWpeAndroidVendor() {
  const vendor = resolveWpeAndroidVendor();
  if (vendor) return vendor;
  throw new Error(
    "wpe-android runtime missing — run packages/engine/libraries/webui/scripts/fetch-wpe-android.mjs " +
    "in the engine checkout, or stage the extracted wpeview AAR at " +
    "<app>/node_modules/@downdraft/engine/libraries/webui/vendor/wpe-android. " +
    "The large WPE runtime is not currently carried by the npm Android artifact packages.",
  );
}

// small-icu full-flavor libnode needs the exact-version external ICU data
// for break iteration (Intl.Segmenter). build-android.mjs stages icudt*l.dat
// beside libnode; carry it inside the extracted bundle so android-shell can
// point NODE_ICU_DATA at it before node::Start. The data is endian-tagged
// little-endian and shared by every Android ABI here, so stage one copy.
if (nodeFlavor === "full") {
  let stagedIcu = false;
  for (let i = 0; i < abis.length; i++) {
    if (stagedIcu) continue;
    const abi = abis[i];
    const dir = dirname(await resolveLibnode(abi));
    const dat = readdirSync(dir).find((f) => /^icudt\d+l\.dat$/.test(f));
    if (!dat) {
      console.warn(`[package-mobile] ${abi}: no icudt*l.dat beside libnode — Intl.Segmenter remains crash-prone`);
      continue;
    }
    const dest = join(bundleDir, "icu", dat);
    mkdirSync(dirname(dest), { recursive: true });
    copyFileSync(join(dir, dat), dest);
    stagedIcu = true;
    console.log(`[package-mobile] staged ICU data ${dat} → bundle/icu/`);
  }
}

// manifest.txt — the shell's extractor follows this verbatim (AAssetDir
// can't enumerate subdirectories). aapt2 silently drops asset paths with
// dot-prefixed segments (.bun, .gitignore), so each line is
// "asset_path\tdest_path": dot-segments are staged as "_<rest>" while the
// extractor restores the verbatim destination path.
function aaptSafePath(rel) {
  return rel.split("/").map((s) => (s.startsWith(".") ? `_${s.slice(1)}` : s)).join("/");
}
{
  const seen = new Map();
  const lines = walkDir(bundleDir).map((f) => {
    const dest = relative(bundleDir, f).replace(/\\/g, "/");
    const asset = aaptSafePath(dest);
    const prev = seen.get(asset);
    if (prev && prev !== dest) throw new Error(`asset-path collision: "${dest}" vs "${prev}"`);
    seen.set(asset, dest);
    if (asset !== dest) {
      const target = join(bundleDir, asset);
      mkdirSync(dirname(target), { recursive: true });
      renameSync(f, target);
    }
    return `${asset}\t${dest}`;
  });
  lines.push("manifest.txt\tmanifest.txt");
  writeFileSync(join(bundleDir, "manifest.txt"), lines.sort().join("\n") + "\n");
}

// ── Native libs ──

const nativeStage = join(stageRoot, "lib");

// NDK discovery — needed for libc++_shared.so fallback and llvm-strip.
const ndkRoot = process.env.ANDROID_NDK_HOME ?? process.env.ANDROID_NDK ??
  readdirSync(join(sdkRoot, "ndk")).map((v) => join(sdkRoot, "ndk", v))
    .filter((d) => existsSync(join(d, "toolchains"))).sort().pop();
const stripTool = (() => {
  if (!ndkRoot) return null;
  const prebuiltDir = join(ndkRoot, "toolchains/llvm/prebuilt");
  if (!existsSync(prebuiltDir)) return null;
  for (const host of readdirSync(prebuiltDir)) {
    const p = join(prebuiltDir, host, "bin", process.platform === "win32" ? "llvm-strip.exe" : "llvm-strip");
    if (existsSync(p)) return p;
  }
  return null;
})();

// Which optional engine cdylibs the bundle references — scan staged .mjs
// for the crate's base token (dlopen paths derive sonames from
// "downdraft_<lib>"). Unreferenced libs cost only APK size (never dlopened
// → never mapped), but pruning them keeps packages honest per app.
const bundleText = walkDir(bundleDir)
  .filter((f) => f.endsWith(".mjs") || f.endsWith(".js"))
  .map((f) => readFileSync(f, "utf-8"))
  .join("\n");

for (const abi of abis.values()) {
  const triple = ABIS[abi];
  const libDir = join(nativeStage, abi);
  mkdirSync(libDir, { recursive: true });

  const libnode = await resolveLibnode(abi);

  // WPE runtime — the whole AAR jni/<abi>/ tree (libWPEWebKit-2.0, libwpe,
  // libWPEBackend-android, glib/soup/gstreamer, libc++_shared, …) rides in
  // jniLibs so every soname resolves from the app's native lib dir.
  if (wpeAndroid) {
    const wpeJni = join(requireWpeAndroidVendor(), "jni", abi);
    if (!existsSync(wpeJni)) {
      throw new Error(`wpe-android runtime incomplete — missing jni/${abi} under ${dirname(wpeJni)}`);
    }
    for (const f of readdirSync(wpeJni).filter((f) => f.endsWith(".so"))) {
      copyFileSync(join(wpeJni, f), join(libDir, f));
    }
    console.log(`[package-mobile] staged wpe-android runtime → lib/${abi}/`);
  }

  const nodePlat = `android-${abi.startsWith("arm64") ? "arm64" : "x64"}`;
  let artifactLibDir = null;
  let shellSo;
  if (monorepoTree) {
    // Monorepo development path — rebuild the scattered crate dist/ trees.
    run("node", [join(monorepoRoot, "scripts/build-native.mjs"), `--target=${triple}`, "--profile=release"], {
      cwd: monorepoRoot,
      env: { ...process.env, DOWNDRAFT_LIBNODE_DIR: dirname(libnode) },
    });
    shellSo = join(monorepoRoot, "packages/android-shell/dist", nodePlat, "libdowndraft_android.so");
  } else {
    // Published CLI path — the lockstep npm artifact package carries one
    // flat lib/ dir containing the shell plus all Android engine cdylibs.
    artifactLibDir = await resolveAndroidArtifactDir(abi);
    if (!artifactLibDir) {
      throw new Error(`Android native artifacts for ${nodePlat} not found — expected @downdraft/native-${nodePlat}@${cliVersion} on npm`);
    }
    shellSo = join(artifactLibDir, "libdowndraft_android.so");
  }

  // libdowndraft_android.so — the shell (platform statics inside).
  if (!existsSync(shellSo)) throw new Error(`shell lib missing: ${shellSo}`);
  copyFileSync(shellSo, join(libDir, "libdowndraft_android.so"));

  copyFileSync(libnode, join(libDir, "libnode.so"));

  // libc++_shared.so — libnode.so NEEDs it (Rust crates static-link libc++
  // and don't). Prefer the sibling staged by build-android.mjs — it comes
  // from the same NDK that built libnode (a mismatched libc++ can lack
  // symbols libnode references). Fall back to the NDK sysroot lib dir.
  const cxxCandidates = [join(dirname(libnode), "libc++_shared.so")];
  if (ndkRoot) {
    cxxCandidates.push(join(ndkRoot,
      "toolchains/llvm/prebuilt/linux-x86_64/sysroot/usr/lib", triple, "libc++_shared.so"));
  }
  const cxxShared = cxxCandidates.find(existsSync);
  if (cxxShared) {
    copyFileSync(cxxShared, join(libDir, "libc++_shared.so"));
  } else {
    console.warn("[package-mobile] libc++_shared.so not found — libnode will fail to load");
  }

  // Optional engine cdylibs — stage only what the bundle references (or
  // --libs= forces). JS resolves them by soname via the app lib dir.
  const wantedLib = (token) => {
    const name = token.replace(/^downdraft_/, "");
    if (excludeLibs.includes(name) || excludeLibs.includes(token)) return false;
    return forceLibs.includes(name) || forceLibs.includes(token) || bundleText.includes(token);
  };
  if (artifactLibDir) {
    readdirSync(artifactLibDir)
      .filter((f) => /^libdowndraft_.+\.so$/.test(f) && f !== "libdowndraft_android.so")
      .forEach((f) => {
        const token = f.slice(3, -3);
        if (!wantedLib(token)) {
          console.log(`[package-mobile] skipping ${token} — not referenced by bundle`);
          return;
        }
        copyFileSync(join(artifactLibDir, f), join(libDir, f));
      });
  } else {
    const crates = await import(fileURLToPath(new URL("../../../scripts/native-crates.mjs", import.meta.url)));
    for (const crate of crates.CRATES.values()) {
      if (crate.androidOnly || crate.noAndroid) continue;
      if (!wantedLib(crate.lib)) {
        console.log(`[package-mobile] skipping ${crate.lib} — not referenced by bundle`);
        continue;
      }
      const file = `lib${crate.lib}.so`;
      const src = join(monorepoRoot, crate.dest, nodePlat, file);
      if (existsSync(src)) copyFileSync(src, join(libDir, file));
    }
  }

  // App-native cdylibs — <app>/native/dist/android-<arch>/lib*.so ride in
  // jniLibs like the engine crates: the OS installs them to the app's native
  // lib dir, where koffi/Deno.dlopen resolves them by bare soname (same
  // mechanism lib-paths.ts's android branch relies on).
  const appPlatDir = join(appDir, "native", "dist", nodePlat);
  if (existsSync(appPlatDir)) {
    for (const f of readdirSync(appPlatDir)) {
      if (f.startsWith("lib") && f.endsWith(".so")) {
        copyFileSync(join(appPlatDir, f), join(libDir, f));
        console.log(`[package-mobile] staged app-native ${f} → lib/${abi}/`);
      }
    }
  }

  // Strip staged .so's — debug info and the symtab never map at runtime, so
  // this is pure APK/install size (libnode alone sheds ~25MB). Crash
  // symbolication still works: .dynsym and unwind info are preserved.
  if (doStrip && stripTool) {
    for (const f of readdirSync(libDir).filter((f) => f.endsWith(".so"))) {
      try { run(stripTool, ["--strip-unneeded", join(libDir, f)]); } catch { /* keep unstripped */ }
    }
  }
}

// ── APK assembly ──

// Shell Java runtime — a tiny always-present dex layer. NativeActivity's
// private content view is not a text editor and does not implement
// onCreateInputConnection, so Android's IME has no editable target. These
// classes provide a focusable transparent view plus an InputConnection whose
// native methods inject committed text/key events into the platform queue.
const javaSrcRoot = join(stageRoot, "dd-java-src");
const javaSrcFiles = [];
const writeJava = (fqcn, body) => {
  const pkg = fqcn.slice(0, fqcn.lastIndexOf("."));
  const cls = fqcn.slice(fqcn.lastIndexOf(".") + 1);
  const dir = join(javaSrcRoot, ...pkg.split("."));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${cls}.java`), body);
  javaSrcFiles.push(join(dir, `${cls}.java`));
};
writeJava("com.downdraft.shell.NativeShell",
`package com.downdraft.shell;

import android.app.Activity;
import android.content.Context;
import android.view.View;
import android.view.ViewGroup;
import android.view.inputmethod.InputMethodManager;

/** Install/focus the IME target without subclassing android.app.NativeActivity. */
public final class NativeShell {
    private NativeShell() {}

    private static NativeContentView install(Activity activity) {
        ViewGroup content = activity.findViewById(android.R.id.content);
        for (int i = 0; i < content.getChildCount(); i++) {
            View child = content.getChildAt(i);
            if (child instanceof NativeContentView) return (NativeContentView) child;
        }
        NativeContentView view = new NativeContentView(activity);
        content.addView(view, new ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT));
        return view;
    }

    public static boolean focusAndShow(Activity activity) {
        NativeContentView view = install(activity);
        view.setFocusable(true);
        view.setFocusableInTouchMode(true);
        boolean focused = view.requestFocus();
        InputMethodManager imm = (InputMethodManager)
                activity.getSystemService(Context.INPUT_METHOD_SERVICE);
        boolean shown = imm.showSoftInput(view, 0);
        return focused && shown;
    }

    public static boolean hide(Activity activity) {
        InputMethodManager imm = (InputMethodManager)
                activity.getSystemService(Context.INPUT_METHOD_SERVICE);
        return imm.hideSoftInputFromWindow(
                activity.getWindow().getDecorView().getWindowToken(), 0);
    }
}
`);
writeJava("com.downdraft.shell.NativeContentView",
`package com.downdraft.shell;

import android.content.Context;
import android.text.InputType;
import android.view.View;
import android.view.inputmethod.EditorInfo;
import android.view.inputmethod.InputConnection;

/** Transparent focusable editor target for the NativeActivity surface. */
public class NativeContentView extends View {
    public NativeContentView(Context context) {
        super(context);
        setFocusable(true);
        setFocusableInTouchMode(true);
        setWillNotDraw(true);
    }

    @Override
    public boolean onCheckIsTextEditor() {
        return true;
    }

    @Override
    public InputConnection onCreateInputConnection(EditorInfo outAttrs) {
        outAttrs.inputType = InputType.TYPE_CLASS_TEXT
                | InputType.TYPE_TEXT_FLAG_MULTI_LINE;
        outAttrs.imeOptions = EditorInfo.IME_ACTION_NONE
                | EditorInfo.IME_FLAG_NO_FULLSCREEN;
        return new NativeInputConnection(this);
    }
}
`);
writeJava("com.downdraft.shell.NativeInputConnection",
`package com.downdraft.shell;

import android.view.KeyEvent;
import android.view.View;
import android.view.inputmethod.BaseInputConnection;
import android.view.inputmethod.EditorInfo;

/**
 * InputConnection bridge into the native event queue. BaseInputConnection
 * keeps a small local editable for the IME's surrounding-text queries; the
 * authoritative document remains in JS. Committed text is injected as
 * textinput, while command keys are injected as key down/up pairs.
 */
public class NativeInputConnection extends BaseInputConnection {
    static {
        // NativeActivity dlopens the shell itself rather than loading it
        // through the application ClassLoader, so JNI lookup cannot see its
        // methods until the same .so is registered here. dlopen of the same
        // installed path reuses the existing handle — platform statics stay
        // singleton.
        System.loadLibrary("downdraft_android");
    }

    public NativeInputConnection(View targetView) {
        super(targetView, true);
    }

    private static native void nativeCommitText(String text);
    private static native void nativeKeyEvent(int keyCode, int unicodeChar, boolean down);

    @Override
    public boolean commitText(CharSequence text, int newCursorPosition) {
        if (text != null && text.length() > 0) {
            nativeCommitText(text.toString());
        }
        return super.commitText(text, newCursorPosition);
    }

    @Override
    public boolean setComposingText(CharSequence text, int newCursorPosition) {
        // There is no composing-region API in the engine yet. Keeping the
        // composition in the fallback editable lets the IME complete it;
        // commitText above is what reaches the document.
        return super.setComposingText(text, newCursorPosition);
    }

    @Override
    public boolean deleteSurroundingText(int beforeLength, int afterLength) {
        int before = Math.min(Math.max(beforeLength, 0), 256);
        int after = Math.min(Math.max(afterLength, 0), 256);
        for (int i = 0; i < before; i++) {
            nativeKeyEvent(KeyEvent.KEYCODE_DEL, 0, true);
            nativeKeyEvent(KeyEvent.KEYCODE_DEL, 0, false);
        }
        for (int i = 0; i < after; i++) {
            nativeKeyEvent(KeyEvent.KEYCODE_FORWARD_DEL, 0, true);
            nativeKeyEvent(KeyEvent.KEYCODE_FORWARD_DEL, 0, false);
        }
        return super.deleteSurroundingText(beforeLength, afterLength);
    }

    @Override
    public boolean sendKeyEvent(KeyEvent event) {
        if (event.getAction() == KeyEvent.ACTION_DOWN
                || event.getAction() == KeyEvent.ACTION_UP) {
            nativeKeyEvent(event.getKeyCode(), event.getUnicodeChar(),
                    event.getAction() == KeyEvent.ACTION_DOWN);
            return true;
        }
        if (event.getAction() == KeyEvent.ACTION_MULTIPLE
                && event.getCharacters() != null) {
            nativeCommitText(event.getCharacters());
            return true;
        }
        return super.sendKeyEvent(event);
    }

    @Override
    public boolean performEditorAction(int actionCode) {
        if (actionCode == EditorInfo.IME_ACTION_DONE
                || actionCode == EditorInfo.IME_ACTION_GO
                || actionCode == EditorInfo.IME_ACTION_SEND
                || actionCode == EditorInfo.IME_ACTION_NEXT) {
            nativeKeyEvent(KeyEvent.KEYCODE_ENTER, 10, true);
            nativeKeyEvent(KeyEvent.KEYCODE_ENTER, 10, false);
            return true;
        }
        return super.performEditorAction(actionCode);
    }
}
`);

// WPE Java runtime — dex the AAR's classes.jar (WKRuntime bootstrap,
// WPEServices, the WPEApplication class the manifest names) and stage its
// AssetManager payload (gio modules, fontconfig, injected-bundles —
// WKRuntime.initialize copies them to filesDir at first run).
let wpeServicesXml = "";
const wpeResZip = join(stageRoot, "wpe-res.zip");
const d8 = join(bt, "d8");
if (!existsSync(d8)) throw new Error(`missing build-tool d8 in ${bt}`);
const dexInputs = [];
if (wpeAndroid) {
  const vendor = requireWpeAndroidVendor();
  dexInputs.push(join(vendor, "classes.jar"));
  // Java support classes compiled alongside the shell dex:
  //   - WpeAppComponentFactory: libWPEAndroidCommon.so embeds a full static
  //     libc++ and exports all 915 of its symbols. WPEApplication's static
  //     init System.loadLibrary("WPEAndroidRuntime") pulls it into the
  //     classloader namespace's global group BEFORE libc++_shared.so ever
  //     loads, so libnode's undefined libc++ symbols (operator new/delete,
  //     exception machinery, std::*) bind to the wrong copy and node::Start
  //     dies on a C++ exception ~ms in. An AppComponentFactory is the one
  //     hook that runs before the Application class initializes — its
  //     instantiateApplication preloads libc++_shared so it wins the
  //     global-group lookup in every app process.
  //   - optional stub Application (--wpe-app-class): keeps WPE packaged
  //     but inert for bisecting (DD_LIB_PRELOAD in the shell then drives
  //     the load order manually).
  writeJava("org.downdraft.webui.WpeAppComponentFactory",
`package org.downdraft.webui;
public class WpeAppComponentFactory extends android.app.AppComponentFactory {
    @Override
    public android.app.Application instantiateApplication(
            ClassLoader cl, String className)
            throws InstantiationException, IllegalAccessException,
                   ClassNotFoundException {
        System.loadLibrary("c++_shared");
        return super.instantiateApplication(cl, className);
    }
}
`);
  if (wpeAppClass !== "org.wpewebkit.WPEApplication") {
    writeJava(wpeAppClass,
      `package ${wpeAppClass.slice(0, wpeAppClass.lastIndexOf("."))};\n` +
      `public class ${wpeAppClass.slice(wpeAppClass.lastIndexOf(".") + 1)} ` +
      `extends android.app.Application {}\n`);
    console.log(`[package-mobile] wpe-android: stub application class ${wpeAppClass}`);
  }
}

const javaOut = join(stageRoot, "dd-java-classes");
run("javac", ["--release", "11", "-cp", androidJar, "-d", javaOut, ...javaSrcFiles]);
run("jar", ["cf", join(stageRoot, "dd-java.jar"), "-C", javaOut, "."]);
dexInputs.push(join(stageRoot, "dd-java.jar"));
run(d8, ["--release", "--min-api", minSdk, "--lib", androidJar,
  "--output", stageRoot, ...dexInputs]);

if (wpeAndroid) {
  const vendor = requireWpeAndroidVendor();
  cpSync(join(vendor, "assets"), join(stageRoot, "assets"), { recursive: true });
  // WPEServices WebProcess/NetworkProcess slot declarations, verbatim from
  // the AAR manifest — the service subprocesses are how WPEWebKit isolates
  // its render/network work on Android.
  const aarManifest = readFileSync(join(vendor, "AndroidManifest.xml"), "utf-8");
  wpeServicesXml = aarManifest.match(/<service\b[\s\S]*?\/>/g)?.join("\n") ?? "";
  // AAR res/ — R references in classes.jar resolve through resources.arsc.
  const resDir = join(vendor, "res");
  if (existsSync(resDir) && readdirSync(resDir).length) {
    run(join(bt, "aapt2"), ["compile", "--dir", resDir, "-o", wpeResZip]);
  }
  console.log(`[package-mobile] wpe-android: dex'd classes.jar, staged ` +
    `runtime assets + ${wpeServicesXml.split("<service").length - 1} service slots`);
}

async function compileIconResources() {
  if (!iconPath) return null;
  const resRoot = join(stageRoot, "dd-icon-res");
  const sizes = [["mdpi", 48], ["hdpi", 72], ["xhdpi", 96], ["xxhdpi", 144], ["xxxhdpi", 192]];
  let img = null;
  try {
    const { Jimp } = await import("jimp");
    img = await Jimp.read(iconPath);
  } catch { /* unreadable — png fallback below */ }
  if (img) {
    for (const [density, px] of sizes.values()) {
      const dir = join(resRoot, `mipmap-${density}`);
      mkdirSync(dir, { recursive: true });
      await img.clone().resize({ w: px, h: px }).write(join(dir, "ic_launcher.png"));
    }
  } else if (/\.png$/i.test(iconPath)) {
    const dir = join(resRoot, "mipmap-nodpi");
    mkdirSync(dir, { recursive: true });
    copyFileSync(iconPath, join(dir, "ic_launcher.png"));
  } else {
    console.warn(`[package-mobile] icon ${iconPath} is not decodable as a bitmap — APK launcher icon omitted`);
    return null;
  }
  const out = join(stageRoot, "icon-res.zip");
  run(join(bt, "aapt2"), ["compile", "--dir", resRoot, "-o", out]);
  return out;
}
const iconResZip = await compileIconResources();

const manifestTplPath = [
  join(monorepoRoot, "packages/android-shell/AndroidManifest.xml"),
  join(scriptDir, "../templates/android/AndroidManifest.xml"),
].find(existsSync);
if (!manifestTplPath) throw new Error("AndroidManifest.xml template missing from @downdraft/cli");
const manifestTpl = readFileSync(manifestTplPath, "utf-8");
const manifest = manifestTpl
  .replaceAll("@APP_ID@", appId)
  .replaceAll("@APP_NAME@", appName.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll('"', "&quot;"))
  .replaceAll("@VERSION_CODE@", String(versionCode))
  .replaceAll("@VERSION_NAME@", versionName.replaceAll("&", "&amp;").replaceAll("<", "&lt;"))
  .replaceAll("@MIN_SDK@", minSdk)
  .replaceAll("@DEBUGGABLE@", modeArg === "dev" ? "true" : "false")
  .replaceAll("@HAS_CODE@", "true")
  // WPEApplication's static init detects process kind (main/web/network)
  // and loads the right per-process libs — required for service spawning.
  .replaceAll("@APPLICATION_NAME_ATTR@",
    wpeAndroid ? `android:name="${wpeAppClass}"` : "")
  // Loads libc++_shared before WPEApplication's static init can pull in
  // libWPEAndroidCommon's embedded-libc++ exports (see dd-java comment).
  .replaceAll("@APP_COMPONENT_FACTORY_ATTR@",
    wpeAndroid ? 'android:appComponentFactory="org.downdraft.webui.WpeAppComponentFactory"' : "")
  .replaceAll("@APP_ICON_ATTR@", iconResZip ? 'android:icon="@mipmap/ic_launcher"' : "")
  .replaceAll("@EXTRA_APPLICATION_XML@", wpeServicesXml);
writeFileSync(join(stageRoot, "AndroidManifest.xml"), manifest);

const unsigned = join(stageRoot, "unsigned.apk");
const aligned = join(stageRoot, "aligned.apk");
const outfile = resolve(outfileArg);

run(join(bt, "aapt2"), [
  "link", "-o", unsigned,
  "-I", androidJar,
  "--manifest", join(stageRoot, "AndroidManifest.xml"),
  "-A", join(stageRoot, "assets"),
  ...(iconResZip ? ["-R", iconResZip] : []),
  ...(existsSync(wpeResZip) ? ["-R", wpeResZip] : []),
  "--auto-add-overlay",
]);

// jniLibs → lib/<abi>/*.so inside the APK (extractNativeLibs=true allows
// compressed storage — plain zip is correct here). classes.dex is a raw
// root entry: the small shell IME layer always ships; WPE adds its runtime
// bootstrap to the same dex when enabled.
const zipEntries = ["lib", "classes.dex"];
run("zip", ["-qr", unsigned, ...zipEntries], { cwd: stageRoot });
run(join(bt, "zipalign"), ["-f", "-p", "4", unsigned, aligned]);

// Sign with the standard Android debug key unless a keystore is provided.
const envValue = (name) => process.env[name] || undefined;
const explicitKeystore = flagValue("keystore") ?? envValue("DOWNDRAFT_ANDROID_KEYSTORE");
const keystore = resolve(explicitKeystore ?? join(process.env.HOME ?? "", ".android/debug.keystore"));
const ksPassFlag = flagValue("keystore-pass");
const keyPassFlag = flagValue("key-pass");
const ksPass = ksPassFlag ?? envValue("DOWNDRAFT_ANDROID_KEYSTORE_PASS") ?? "android";
const keyPass = keyPassFlag ?? envValue("DOWNDRAFT_ANDROID_KEY_PASS") ?? ksPass;
const ksAlias = flagValue("keystore-alias") ?? envValue("DOWNDRAFT_ANDROID_KEYSTORE_ALIAS") ?? "androiddebugkey";
const ksPassSpec = ksPassFlag !== undefined
  ? `pass:${ksPassFlag}`
  : envValue("DOWNDRAFT_ANDROID_KEYSTORE_PASS") ? "env:DOWNDRAFT_ANDROID_KEYSTORE_PASS" : `pass:${ksPass}`;
const keyPassSpec = keyPassFlag !== undefined
  ? `pass:${keyPassFlag}`
  : envValue("DOWNDRAFT_ANDROID_KEY_PASS") ? "env:DOWNDRAFT_ANDROID_KEY_PASS" : ksPassSpec;
if (!existsSync(keystore)) {
  if (explicitKeystore) throw new Error(`Android signing keystore not found: ${keystore}`);
  console.log("[package-mobile] no debug keystore — generating one");
  mkdirSync(dirname(keystore), { recursive: true });
  run("keytool", [
    "-genkeypair", "-v", "-keystore", keystore,
    ...(keyPass !== ksPass ? ["-storetype", "JKS"] : []),
    "-storepass", ksPass, "-alias", ksAlias, "-keypass", keyPass,
    "-keyalg", "RSA", "-keysize", "2048", "-validity", "10000",
    "-dname", "CN=Android Debug,O=Downdraft,C=US",
  ]);
}
mkdirSync(dirname(outfile), { recursive: true });
run(join(bt, "apksigner"), [
  "sign", "--ks", keystore, "--ks-pass", ksPassSpec,
  "--ks-key-alias", ksAlias, "--key-pass", keyPassSpec,
  "--out", outfile, aligned,
]);

console.log(`\n[package-mobile] ${outfile}`);
console.log(`  app:    ${appName} (${appId}) v${versionName} (${versionCode})`);
console.log(`  abis:   ${abis.join(", ")}`);
console.log(`  bundle: ${entrypoints.length} entries, ${stagedAssets} assets`);

// ── install / launch ──

if (doInstall) {
  run(adb, ["install", "-r", outfile]);
}
if (doLaunch) {
  run(adb, ["shell", "am", "start", "-n", `${appId}/android.app.NativeActivity`]);
  console.log(`[package-mobile] launched — logs: adb logcat -s downdraft:D`);
}
