import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { findPluginVersion } from "../src/config";

describe("findPluginVersion", () => {
  const root = mkdtempSync(join(tmpdir(), "plugin-root-"));
  mkdirSync(join(root, ".claude-plugin"));
  writeFileSync(join(root, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "honcho", version: "9.8.7" }));
  mkdirSync(join(root, "dist", "skills"), { recursive: true });

  test.each([
    ["a hook bundle in dist/", join(root, "dist")],
    ["a skill runner in dist/skills/", join(root, "dist", "skills")],
    ["the plugin root", root],
  ])("finds the manifest from %s", (_, dir) => {
    expect(findPluginVersion(dir)).toBe("9.8.7");
  });

  test("is unknown with no manifest above", () => {
    expect(findPluginVersion(mkdtempSync(join(tmpdir(), "no-plugin-")))).toBe("unknown");
  });
});
