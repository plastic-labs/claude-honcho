import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { loadConfig } from "../src/config";
import { createHonchoClient } from "../src/honcho-client";
import { handleSetConfig } from "../src/mcp/server";

describe("an invalid workspace or peer name", () => {
  let dir: string;
  let saved: NodeJS.ProcessEnv;
  const write = (block: object) =>
    writeFileSync(process.env.HONCHO_CONFIG_PATH!, JSON.stringify({ hosts: { claude_code: { apiKey: "k", schemaVersion: 2, ...block } } }));

  beforeEach(() => {
    saved = { ...process.env };
    for (const k of Object.keys(process.env)) if (k.startsWith("HONCHO_")) delete process.env[k];
    dir = mkdtempSync(join(tmpdir(), "honcho-names-"));
    process.env.HONCHO_CONFIG_PATH = join(dir, "config.json");
  });

  afterEach(() => {
    process.env = saved;
    rmSync(dir, { recursive: true, force: true });
  });

  test("is reported in one line at config load", () => {
    write({ workspace: "my workspace" });
    expect(loadConfig("claude_code")?.invalid).toBe(
      '[honcho] workspace "my workspace" is invalid: use only letters, numbers, _ and -. Memory is off until it is fixed in ~/.honcho/config.json.',
    );
  });

  test("covers peer names too", () => {
    write({ peerName: "jane doe", aiPeer: "claude.code" });
    expect(loadConfig("claude_code")?.invalid).toContain('peerName "jane doe" is invalid');
    expect(loadConfig("claude_code")?.invalid).toContain('aiPeer "claude.code" is invalid');
  });

  test("valid names load as before", () => {
    write({ workspace: "my-workspace_2", peerName: "jane" });
    expect(loadConfig("claude_code")?.invalid).toBeUndefined();
  });

  test("the client says which name, not a raw validation error", async () => {
    write({ workspace: "my workspace" });
    await expect(createHonchoClient(loadConfig("claude_code")!)).rejects.toThrow('workspace "my workspace" is invalid');
  });

  test("set_config refuses it and leaves the file alone", async () => {
    write({ workspace: "good" });
    const before = readFileSync(process.env.HONCHO_CONFIG_PATH!, "utf-8");
    const res = await handleSetConfig({ field: "workspace", value: "my workspace", confirm: true });
    expect(res.isError).toBe(true);
    expect(JSON.parse(res.content[0].text).error).toBe('workspace "my workspace" is invalid: use only letters, numbers, _ and -');
    expect(readFileSync(process.env.HONCHO_CONFIG_PATH!, "utf-8")).toBe(before);
  });
});
