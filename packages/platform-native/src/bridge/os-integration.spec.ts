import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createOsIntegration, __osIntegrationInternals } from "./os-integration";

const savedEnv = {
  XDG_DATA_HOME: process.env.XDG_DATA_HOME,
  PATH: process.env.PATH,
};

afterEach(() => {
  if (savedEnv.XDG_DATA_HOME === undefined) delete process.env.XDG_DATA_HOME;
  else process.env.XDG_DATA_HOME = savedEnv.XDG_DATA_HOME;
  process.env.PATH = savedEnv.PATH;
});

function mockXdg(root: string): { log: string } {
  const bin = join(root, "bin");
  mkdirSync(bin, { recursive: true });
  const log = join(root, "xdg.log");
  ["xdg-mime", "xdg-settings", "update-desktop-database", "update-mime-database"].forEach((name) => {
    const path = join(bin, name);
    writeFileSync(path, `#!/bin/sh\nprintf '%s %s\\n' "${name}" "$*" >> "${log}"\nexit 0\n`);
    chmodSync(path, 0o755);
  });
  process.env.PATH = `${bin}:${savedEnv.PATH ?? ""}`;
  return { log };
}

describe("os-integration helpers", () => {
  test("normalizes schemes, extensions, and ids", () => {
    expect(__osIntegrationInternals.normalizeScheme("MyApp://")).toBe("myapp");
    expect(__osIntegrationInternals.normalizeScheme("1bad")).toBeNull();
    expect(__osIntegrationInternals.normalizeExtension(".DDScene")).toBe("ddscene");
    expect(__osIntegrationInternals.normalizeExtension("../bad")).toBeNull();
    expect(__osIntegrationInternals.sanitizeId("Example App.Scene!")).toBe("example-app.scene");
  });

  test("desktop entries carry %U and mime types", () => {
    const contents = __osIntegrationInternals.linuxDesktopEntry({
      desktopId: "example.test",
      name: "Example",
      command: ["/opt/example/example", "arg with space"],
      mimeTypes: ["x-scheme-handler/example"],
    });
    expect(contents).toContain('Exec="/opt/example/example" "arg with space" %U');
    expect(contents).toContain("MimeType=x-scheme-handler/example;");
  });

  test("desktop and XML helpers cannot inject line or markup structure", () => {
    const contents = __osIntegrationInternals.linuxDesktopEntry({
      desktopId: "example.test",
      name: "Example\nExec=/evil",
      command: ["/opt/example/100%app"],
      mimeTypes: ["application/x-example"],
      iconPath: "/opt/example/icon\nExec=/evil.png",
    });
    expect(contents).toContain("Name=Example Exec=/evil");
    expect(contents).toContain('"/opt/example/100%%app"');
    expect(contents).not.toContain("Name=Example\nExec");
    expect(contents).toContain("Icon=/opt/example/icon Exec=/evil.png");
    expect(__osIntegrationInternals.xmlEscape(`A&B <"x">`)).toBe("A&amp;B &lt;&quot;x&quot;&gt;");
    expect(__osIntegrationInternals.normalizeMimeType('application/x-ok')).toBe("application/x-ok");
    expect(__osIntegrationInternals.normalizeMimeType('application/x-bad" evil')).toBeNull();
  });
});

describe("linux runtime registration", () => {
  test("writes a scheme desktop entry and installs a default handler", async () => {
    if (process.platform !== "linux") return;
    const root = mkdtempSync(join(tmpdir(), "dd-osint-"));
    const { log } = mockXdg(root);
    process.env.XDG_DATA_HOME = join(root, "data");
    try {
      const integration = createOsIntegration("downdraft-testapp");
      const ok = await integration.registerUrlScheme({
        scheme: "ddtest",
        displayName: "DD Test Link",
        executablePath: "/opt/ddtest/run",
      });
      expect(ok).toBe(true);
      const desktop = readFileSync(join(root, "data/applications/downdraft-testapp-ddtest-handler.desktop"), "utf-8");
      expect(desktop).toContain('Exec="/opt/ddtest/run" %U');
      expect(desktop).toContain("MimeType=x-scheme-handler/ddtest;");
      expect(readFileSync(log, "utf-8")).toContain("xdg-mime default downdraft-testapp-ddtest-handler.desktop x-scheme-handler/ddtest");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("writes custom mime metadata for a file association", async () => {
    if (process.platform !== "linux") return;
    const root = mkdtempSync(join(tmpdir(), "dd-osint-"));
    mockXdg(root);
    process.env.XDG_DATA_HOME = join(root, "data");
    try {
      const integration = createOsIntegration("downdraft-testapp");
      const ok = await integration.registerFileType({
        extension: ".ddscene",
        displayName: "DownDraft Scene",
        executablePath: "/opt/ddtest/run",
      });
      expect(ok).toBe(true);
      const desktop = readFileSync(join(root, "data/applications/downdraft-testapp.ddscene.desktop"), "utf-8");
      expect(desktop).toContain("MimeType=application/x-ddscene;");
      const mime = readFileSync(join(root, "data/mime/packages/downdraft-testapp-ddscene.xml"), "utf-8");
      expect(mime).toContain('<mime-type type="application/x-ddscene">');
      expect(mime).toContain('<glob pattern="*.ddscene"/>');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
