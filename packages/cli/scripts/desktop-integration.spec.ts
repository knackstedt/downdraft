import { describe, expect, it } from "bun:test";
// @ts-expect-error — plain .mjs packager helper without a declaration file.
import { linuxIntegration, mimePackageXml } from "./desktop-integration.mjs";

describe("desktop integration metadata", () => {
  it("normalizes and deduplicates protocols and file associations", () => {
    const integration = linuxIntegration({
      protocols: [
        "MyApp",
        { schemes: ["myapp", "dd+test", "not valid!"] },
      ],
      fileAssociations: [
        { ext: ".DDScene", name: "Scene" },
        { ext: ["ddscene", "ddlevel"], mimeType: "application/x-ddlevel", description: "Level" },
        { ext: "badmime", mimeType: "application/x-bad;inject", name: "Bad" },
      ],
    });

    expect(integration.schemes).toEqual(["myapp", "dd+test"]);
    expect(integration.files).toEqual([
      { ext: "ddscene", mimeType: "application/x-ddscene", name: "Scene" },
      { ext: "ddlevel", mimeType: "application/x-ddlevel", name: "Level" },
    ]);
    expect(integration.mimeTypes).toEqual([
      "x-scheme-handler/myapp",
      "x-scheme-handler/dd+test",
      "application/x-ddscene",
      "application/x-ddlevel",
    ]);
  });

  it("writes shared-mime-info XML only for private MIME types", () => {
    const xml = mimePackageXml([
      { ext: "ddscene", mimeType: "application/x-ddscene", name: "Scene & Level" },
      { ext: "png", mimeType: "image/png", name: "PNG image" },
    ]);
    expect(xml).toContain('<mime-type type="application/x-ddscene">');
    expect(xml).toContain("<comment>Scene &amp; Level</comment>");
    expect(xml).toContain('<glob pattern="*.ddscene"/>');
    expect(xml).not.toContain("image/png");
    expect(mimePackageXml([{ ext: "png", mimeType: "image/png", name: "PNG image" }])).toBeNull();
  });
});
