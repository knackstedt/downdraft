// ============================================================================
// os-integration.ts — runtime URL-scheme and file-association registration
//
// Windows uses HKCU\Software\Classes through reg.exe. Linux uses per-user
// desktop entries + shared-mime-info data, then asks xdg-utils to make the
// entry the default handler. Both are explicitly best-effort, per-user, and
// installer-independent. macOS intentionally returns false: durable schemes
// and document types are Info.plist declarations and require .app packaging.
// ============================================================================

import type { AppFileTypeRegistration, AppUrlSchemeRegistration } from "@downdraft/engine/app/shared/types";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { isPackaged } from "../packaged";

export interface OsIntegration {
  registerUrlScheme(opts: AppUrlSchemeRegistration): Promise<boolean>;
  unregisterUrlScheme(scheme: string): Promise<boolean>;
  registerFileType(opts: AppFileTypeRegistration): Promise<boolean>;
  unregisterFileType(extension: string, progid?: string): Promise<boolean>;
}

function commandSucceeded(cmd: string, args: string[]): boolean {
  try {
    const r = spawnSync(cmd, args, { stdio: "ignore" });
    return !r.error && r.status === 0;
  } catch {
    return false;
  }
}

function commandAvailable(cmd: string): boolean {
  const checker = process.platform === "win32" ? "where" : "sh";
  const args = process.platform === "win32" ? [cmd] : ["-c", `command -v "$1"`, "sh", cmd];
  return commandSucceeded(checker, args);
}

function sanitizeId(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9_.-]+/g, "-").replace(/^-+|-+$/g, "");
}

function normalizeScheme(scheme: string): string | null {
  const s = scheme.trim().toLowerCase().replace(/:\/\/$/, "");
  return /^[a-z][a-z0-9+.-]*$/.test(s) ? s : null;
}

function normalizeExtension(extension: string): string | null {
  const raw = extension.trim().toLowerCase();
  const ext = raw.startsWith(".") ? raw.slice(1) : raw;
  return /^[a-z0-9][a-z0-9_-]*$/.test(ext) ? ext : null;
}

function windowsQuote(arg: string): string {
  return `"${arg.replace(/"/g, '\\"')}"`;
}

function desktopQuote(arg: string): string {
  // .desktop Exec tokens use backslash quoting and %-encoded field codes;
  // literal percent characters in paths/arguments must be doubled even inside
  // quotes or the desktop launcher will treat them as malformed field codes.
  return `"${arg
    .replace(/[\r\n]+/g, " ")
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\$/g, "\\$")
    .replace(/`/g, "\\`")
    .replace(/%/g, "%%")}"`;
}

function desktopValue(value: string): string {
  // Desktop-entry values are line-oriented. A display name must never become
  // additional keys through embedded newlines.
  return value.replace(/[\r\n]+/g, " ").trim();
}

function xmlEscape(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function normalizeMimeType(value: string): string | null {
  const mime = value.trim().toLowerCase();
  return /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/.test(mime) ? mime : null;
}

/** Best-effort command used to relaunch this app. Packaged bun binaries are
 *  self-contained; node/deno packages and dev runs need the real entry script
 *  after the runtime executable. Apps with custom launchers should pass an
 *  explicit executablePath. */
export function currentLaunchCommand(extraArgs: readonly string[] = []): string[] {
  const out = [process.execPath];
  const script = process.argv[1];
  try {
    if (script && existsSync(script) && resolve(script) !== resolve(process.execPath)) {
      out.push(resolve(script));
    }
  } catch {
    // Path probes are best-effort — the executable alone is still useful.
  }
  if (!isPackaged() && !script && process.argv[1]) out.push(process.argv[1]);
  out.push(...extraArgs);
  return out;
}

function linuxDataHome(): string {
  return process.env.XDG_DATA_HOME || join(homedir(), ".local", "share");
}

function linuxDesktopEntry(opts: {
  desktopId: string;
  name: string;
  command: string[];
  mimeTypes: string[];
  iconPath?: string;
}): string {
  const exec = `${opts.command.map(desktopQuote).join(" ")} %U`;
  return (
    "[Desktop Entry]\n" +
    "Type=Application\n" +
    `Name=${desktopValue(opts.name)}\n` +
    `Exec=${exec}\n` +
    "NoDisplay=true\n" +
    "StartupNotify=false\n" +
    `MimeType=${opts.mimeTypes.join(";")};\n` +
    (opts.iconPath ? `Icon=${desktopValue(opts.iconPath)}\n` : "")
  );
}

function writeLinuxDesktopFile(desktopId: string, contents: string): string | null {
  try {
    const dir = join(linuxDataHome(), "applications");
    mkdirSync(dir, { recursive: true });
    const path = join(dir, `${desktopId}.desktop`);
    writeFileSync(path, contents);
    return path;
  } catch {
    return null;
  }
}

function linuxMimePackagePath(appId: string, ext: string): string {
  return join(linuxDataHome(), "mime", "packages", `${sanitizeId(appId)}-${sanitizeId(ext)}.xml`);
}

function installLinuxMimeType(appId: string, ext: string, mimeType: string, displayName?: string): boolean {
  // System types already exist; only private application/x-* types need a
  // glob definition. Reinstalling the glob is harmless for custom formats.
  if (!mimeType.startsWith("application/x-")) return true;
  try {
    const path = linuxMimePackagePath(appId, ext);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path,
      `<?xml version="1.0" encoding="UTF-8"?>\n` +
      `<mime-info xmlns="http://www.freedesktop.org/standards/shared-mime-info">\n` +
      `  <mime-type type="${mimeType}">\n` +
      `    <comment>${xmlEscape(displayName ?? `${ext.toUpperCase()} document`)}</comment>\n` +
      `    <glob pattern="*.${ext}"/>\n` +
      `  </mime-type>\n` +
      `</mime-info>\n`);
    if (commandAvailable("update-mime-database")) {
      commandSucceeded("update-mime-database", [join(linuxDataHome(), "mime")]);
    }
    return true;
  } catch {
    return false;
  }
}

function setLinuxDefault(desktopId: string, mimeType: string): boolean {
  const desktopFile = `${desktopId}.desktop`;
  let ok = false;
  if (commandAvailable("xdg-mime")) {
    ok = commandSucceeded("xdg-mime", ["default", desktopFile, mimeType]) || ok;
  }
  if (mimeType.startsWith("x-scheme-handler/") && commandAvailable("xdg-settings")) {
    const scheme = mimeType.slice("x-scheme-handler/".length);
    ok = commandSucceeded("xdg-settings", ["set", "default-url-scheme-handler", scheme, desktopFile]) || ok;
  }
  return ok;
}

function registerLinuxUrlScheme(appId: string, opts: AppUrlSchemeRegistration): boolean {
  const scheme = normalizeScheme(opts.scheme);
  if (!scheme) return false;
  const desktopId = sanitizeId(opts.desktopFileId ?? `${appId}-${scheme}-handler`);
  const mimeType = `x-scheme-handler/${scheme}`;
  const command = opts.executablePath
    ? [opts.executablePath, ...(opts.arguments ?? [])]
    : currentLaunchCommand(opts.arguments ?? []);
  const contents = linuxDesktopEntry({
    desktopId,
    name: opts.displayName ?? `${appId} ${scheme} link`,
    command,
    mimeTypes: [mimeType],
    iconPath: opts.iconPath,
  });
  if (!writeLinuxDesktopFile(desktopId, contents)) return false;
  if (commandAvailable("update-desktop-database")) {
    commandSucceeded("update-desktop-database", [join(linuxDataHome(), "applications")]);
  }
  return setLinuxDefault(desktopId, mimeType);
}

function unregisterLinuxUrlScheme(appId: string, schemeInput: string): boolean {
  const scheme = normalizeScheme(schemeInput);
  if (!scheme) return false;
  const desktopId = sanitizeId(`${appId}-${scheme}-handler`);
  try {
    rmSync(join(linuxDataHome(), "applications", `${desktopId}.desktop`), { force: true });
    return true;
  } catch {
    return false;
  }
}

function registerLinuxFileType(appId: string, opts: AppFileTypeRegistration): boolean {
  const ext = normalizeExtension(opts.extension);
  if (!ext) return false;
  const mimeType = normalizeMimeType(opts.mimeType ?? `application/x-${sanitizeId(ext)}`);
  if (!mimeType) return false;
  const id = sanitizeId(opts.progid ?? `${appId}.${ext}`);
  if (!installLinuxMimeType(appId, ext, mimeType, opts.displayName)) return false;
  const command = opts.executablePath
    ? [opts.executablePath, ...(opts.arguments ?? [])]
    : currentLaunchCommand(opts.arguments ?? []);
  const contents = linuxDesktopEntry({
    desktopId: id,
    name: opts.displayName ?? `${appId} ${ext} document`,
    command,
    mimeTypes: [mimeType],
    iconPath: opts.iconPath,
  });
  if (!writeLinuxDesktopFile(id, contents)) return false;
  if (commandAvailable("update-desktop-database")) {
    commandSucceeded("update-desktop-database", [join(linuxDataHome(), "applications")]);
  }
  return setLinuxDefault(id, mimeType);
}

function unregisterLinuxFileType(appId: string, extension: string, progid?: string): boolean {
  const ext = normalizeExtension(extension);
  if (!ext) return false;
  const id = sanitizeId(progid ?? `${appId}.${ext}`);
  let ok = true;
  try {
    rmSync(join(linuxDataHome(), "applications", `${id}.desktop`), { force: true });
    // Only remove the private glob package this API plausibly owns. System
    // types never got one because installLinuxMimeType skips non-x types.
    rmSync(linuxMimePackagePath(appId, ext), { force: true });
    if (commandAvailable("update-mime-database")) {
      commandSucceeded("update-mime-database", [join(linuxDataHome(), "mime")]);
    }
  } catch {
    ok = false;
  }
  return ok;
}

function reg(args: string[]): boolean {
  return commandSucceeded("reg", args);
}

function regSetValue(key: string, valueName: string | null, data: string): boolean {
  const args = ["add", key];
  if (valueName === null) args.push("/ve");
  else args.push("/v", valueName);
  args.push("/t", "REG_SZ", "/d", data, "/f");
  return reg(args);
}

function windowsOpenCommand(opts: { executablePath?: string; arguments?: string[] }): string {
  const command = opts.executablePath
    ? [opts.executablePath, ...(opts.arguments ?? [])]
    : currentLaunchCommand(opts.arguments ?? []);
  return `${command.map(windowsQuote).join(" ")} "%1"`;
}

function registerWindowsUrlScheme(opts: AppUrlSchemeRegistration): boolean {
  const scheme = normalizeScheme(opts.scheme);
  if (!scheme) return false;
  const root = `HKCU\\Software\\Classes\\${scheme}`;
  const commandKey = `${root}\\shell\\open\\command`;
  let ok = regSetValue(root, null, `URL:${opts.displayName ?? scheme}`);
  ok = regSetValue(root, "URL Protocol", "") && ok;
  if (opts.iconPath) ok = regSetValue(`${root}\\DefaultIcon`, null, opts.iconPath) && ok;
  ok = regSetValue(commandKey, null, windowsOpenCommand(opts)) && ok;
  return ok;
}

function unregisterWindowsUrlScheme(schemeInput: string): boolean {
  const scheme = normalizeScheme(schemeInput);
  if (!scheme) return false;
  return reg(["delete", `HKCU\\Software\\Classes\\${scheme}`, "/f"]);
}

function registerWindowsFileType(appId: string, opts: AppFileTypeRegistration): boolean {
  const ext = normalizeExtension(opts.extension);
  if (!ext) return false;
  const progid = opts.progid ?? `Downdraft.${sanitizeId(appId)}.${ext}`;
  const extKey = `HKCU\\Software\\Classes\\.${ext}`;
  const progKey = `HKCU\\Software\\Classes\\${progid}`;
  let ok = regSetValue(extKey, null, progid);
  ok = regSetValue(progKey, null, opts.displayName ?? `${ext.toUpperCase()} document`) && ok;
  if (opts.mimeType) ok = regSetValue(extKey, "Content Type", opts.mimeType) && ok;
  if (opts.iconPath) ok = regSetValue(`${progKey}\\DefaultIcon`, null, opts.iconPath) && ok;
  ok = regSetValue(`${progKey}\\shell\\open\\command`, null, windowsOpenCommand(opts)) && ok;
  return ok;
}

function unregisterWindowsFileType(appId: string, extension: string, progidInput?: string): boolean {
  const ext = normalizeExtension(extension);
  if (!ext) return false;
  const progid = progidInput ?? `Downdraft.${sanitizeId(appId)}.${ext}`;
  let ok = reg(["delete", `HKCU\\Software\\Classes\\${progid}`, "/f"]);
  // Deleting the extension key removes every alternative/OpenWith entry for
  // that extension, so only remove the default value. reg.exe has no direct
  // delete-default syntax that works across versions; leave the extension key
  // in place with a dangling default rather than damaging other registrations.
  return ok;
}

/** Create the runtime integration surface for one app. */
export function createOsIntegration(appId: string): OsIntegration {
  return {
    registerUrlScheme: async (opts) => {
      if (process.platform === "linux") return registerLinuxUrlScheme(appId, opts);
      if (process.platform === "win32") return registerWindowsUrlScheme(opts);
      return false;
    },
    unregisterUrlScheme: async (scheme) => {
      if (process.platform === "linux") return unregisterLinuxUrlScheme(appId, scheme);
      if (process.platform === "win32") return unregisterWindowsUrlScheme(scheme);
      return false;
    },
    registerFileType: async (opts) => {
      if (process.platform === "linux") return registerLinuxFileType(appId, opts);
      if (process.platform === "win32") return registerWindowsFileType(appId, opts);
      return false;
    },
    unregisterFileType: async (extension, progid) => {
      if (process.platform === "linux") return unregisterLinuxFileType(appId, extension, progid);
      if (process.platform === "win32") return unregisterWindowsFileType(appId, extension, progid);
      return false;
    },
  };
}

// Test-only introspection exports (not part of the app-facing surface).
export const __osIntegrationInternals = {
  desktopQuote,
  linuxDesktopEntry,
  normalizeExtension,
  normalizeScheme,
  sanitizeId,
  windowsOpenCommand,
  xmlEscape,
  normalizeMimeType,
};
