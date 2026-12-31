import { describe, expect, test } from "bun:test";
import { join, resolve } from "node:path";
import { parseLaunchInputs } from "./launch-inputs";

const cwd = resolve("/tmp/downdraft-launch-spec");

describe("parseLaunchInputs", () => {
  test("classifies custom-scheme deep links", () => {
    const ctx = parseLaunchInputs(["exe", "entry", "myapp://open/project/42"], cwd);
    expect(ctx.inputs).toEqual([
      {
        type: "url",
        raw: "myapp://open/project/42",
        url: "myapp://open/project/42",
        scheme: "myapp",
      },
    ]);
    expect(ctx.secondInstance).toBe(false);
  });

  test("resolves file URLs and relative paths against the launching cwd", () => {
    const ctx = parseLaunchInputs([
      "exe",
      "entry",
      "file:///tmp/example%20doc.ddscene",
      "assets/level one.ddscene",
    ], cwd);
    expect(ctx.inputs).toEqual([
      { type: "file", raw: "file:///tmp/example%20doc.ddscene", path: "/tmp/example doc.ddscene" },
      {
        type: "file",
        raw: "assets/level one.ddscene",
        path: join(cwd, "assets/level one.ddscene"),
      },
    ]);
  });

  test("does not mistake Windows drive paths for URL schemes", () => {
    const ctx = parseLaunchInputs(["exe", "entry", "C:\\Users\\me\\scene.ddscene"], "C:\\Users\\me");
    expect(ctx.inputs).toEqual([
      { type: "file", raw: "C:\\Users\\me\\scene.ddscene", path: "C:\\Users\\me\\scene.ddscene" },
    ]);
  });

  test("ignores flags and non-path positional args", () => {
    const ctx = parseLaunchInputs([
      "exe",
      "entry",
      "--devtools",
      "-v",
      "multiplayer",
      "save-slot",
    ], cwd);
    expect(ctx.inputs).toEqual([]);
  });

  test("arguments after -- are still classified when path-like", () => {
    const ctx = parseLaunchInputs(["exe", "entry", "--", "scene.ddscene"], cwd);
    expect(ctx.inputs).toEqual([
      { type: "file", raw: "scene.ddscene", path: join(cwd, "scene.ddscene") },
    ]);
  });

  test("marks forwarded second-instance contexts", () => {
    const ctx = parseLaunchInputs(["exe", "entry", "myapp://x"], cwd, true);
    expect(ctx.secondInstance).toBe(true);
  });
});
