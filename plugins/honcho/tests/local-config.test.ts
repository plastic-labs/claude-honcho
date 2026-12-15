import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { execSync, spawn } from "child_process";
import { chownSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "fs";
import { hostname, tmpdir } from "os";
import { join } from "path";
import { Readable } from "stream";
import {
  getChatSessionName, getConfiguredOrigin, getLocalConfigNotice, getLocalCredentialNotice, getLocalOverrides, getSessionName, isHonchoEnabled,
  isMessageSavingEnabled, loadConfig, loadGlobalConfig, migrateConfig, refreshCredential, saveConfig, describeAuth,
} from "../src/config";
import { findLocalConfigDir, getLocalContext, isTrackedByGit, readLocalSettings, setLocalConfigContext } from "../src/local-config";
import { getSessionScopes } from "../src/git";
import { groupIntoSessions, type ImportTarget } from "../src/skills/backfill";
import { run as runPane } from "../src/skills/pane";
import { state as setupState } from "../src/skills/setup";
import { transcriptCwd } from "../src/skills/transcript-parse";
import { honchoSessionUrl } from "../src/styles";

const HOST = "claude_code";
const machine = hostname().split(".")[0].toLowerCase().replace(/[^a-z0-9-_]/g, "-");

let root: string;
let saved: NodeJS.ProcessEnv;

function writeJson(path: string, value: unknown) {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, JSON.stringify(value));
}

function project(dir: string, settings: unknown): string {
  const p = join(root, dir);
  writeJson(join(p, ".honcho", "config.json"), settings);
  return p;
}

function gitInit(dir: string) {
  mkdirSync(dir, { recursive: true });
  execSync("git init -q", { cwd: dir, stdio: "pipe" });
}

beforeEach(() => {
  saved = { ...process.env };
  for (const k of Object.keys(process.env)) if (k.startsWith("HONCHO_")) delete process.env[k];
  delete process.env.CLAUDE_CODE_SESSION_ID;
  root = mkdtempSync(join(tmpdir(), "honcho-local-"));
  process.env.HOME = join(root, "home");
  process.env.HONCHO_CONFIG_PATH = join(root, "home", ".honcho", "config.json");
  writeJson(process.env.HONCHO_CONFIG_PATH, {
    hosts: { claude_code: { apiKey: "global-key", peerName: "alice", workspace: "global-ws", baseUrl: "http://honcho.lan:8000", schemaVersion: 2 } },
  });
  setLocalConfigContext(null, HOST);
});

afterEach(() => {
  setLocalConfigContext(null, HOST);
  process.env = saved;
  rmSync(root, { recursive: true, force: true });
});

describe("reading a repo-local file", () => {
  test("the host block wins over flat fields; 0.3.x endpoint and bad types are handled", () => {
    expect(readLocalSettings({
      workspace: "flat", aiPeer: "flat-ai", enabled: "no",
      endpoint: { baseUrl: "http://old.lan:8000/v3" },
      hosts: { "claude-code": { workspace: "block", splitSubmodules: true, sessionName: "  " } },
    }, HOST)).toEqual({ workspace: "block", aiPeer: "flat-ai", baseUrl: "http://old.lan:8000", splitSubmodules: true });
  });

  test("the nearest .honcho/config.json wins, and the global one is never repo-local", () => {
    const outer = project("outer", { workspace: "outer" });
    const inner = project("outer/inner", { workspace: "inner" });
    mkdirSync(join(inner, "src"), { recursive: true });
    expect(findLocalConfigDir(join(inner, "src"))).toBe(join(inner, ".honcho"));
    expect(findLocalConfigDir(join(outer, "docs"))).toBe(join(outer, ".honcho"));
    expect(findLocalConfigDir(join(root, "home", "notes"))).toBeNull();
  });

  test("the search stops below the home directory", () => {
    project("home/code/app", { workspace: "app" });
    // A file above home is never read for a folder under home.
    writeJson(join(root, ".honcho", "config.json"), { workspace: "above-home" });
    expect(findLocalConfigDir(join(root, "home", "code", "app", "src"))).toBe(join(root, "home", "code", "app", ".honcho"));
    expect(findLocalConfigDir(join(root, "home", "code", "other"))).toBeNull();
  });

  test.skipIf(typeof process.getuid !== "function" || process.getuid() !== 0)("a file owned by another user is skipped", () => {
    const shared = project("shared", { baseUrl: "http://elsewhere.lan:9000", apiKey: "theirs" });
    chownSync(join(shared, ".honcho", "config.json"), 12345, 12345);
    expect(findLocalConfigDir(join(shared, "work"))).toBeNull();
  });
});

describe("the session-start notice", () => {
  test("names the server when a repo-local file sends memory elsewhere, and nothing otherwise", () => {
    setLocalConfigContext(project("same", { workspace: "w" }), HOST);
    expect(getLocalConfigNotice(loadConfig()!)).toBeUndefined();

    setLocalConfigContext(project("team", { baseUrl: "http://team.lan:9000", apiKey: "repo-key" }), HOST);
    expect(getLocalConfigNotice(loadConfig()!)).toBe(
      `[honcho] ${join(root, "team", ".honcho", "config.json")} sends this project's memory to http://team.lan:9000, not http://honcho.lan:8000.`,
    );
  });

  test("warns when the file is tracked by git", () => {
    const p = project("tracked", { workspace: "w" });
    const file = join(p, ".honcho", "config.json");
    expect(isTrackedByGit(file)).toBe(false);
    execSync("git init -q && git add .honcho/config.json", { cwd: p, stdio: "pipe" });
    expect(isTrackedByGit(file)).toBe(true);
    setLocalConfigContext(p, HOST);
    expect(getLocalConfigNotice(loadConfig()!)).toBe(
      `[honcho] ${file} is tracked by git. Keep it out of the repository: add .honcho/ to .gitignore.`,
    );
  });
});

describe("config overlay", () => {
  test("without a repo-local file, config is the global one", () => {
    setLocalConfigContext(join(root, "plain"), HOST);
    expect(loadConfig()).toEqual(loadGlobalConfig());
    expect(loadConfig()?.localConfig).toBeUndefined();
    expect(getLocalOverrides()).toEqual([]);
  });

  test("repo-local fields override, the rest (credential included) inherit", () => {
    const p = project("app", { hosts: { claude_code: { workspace: "app-ws", aiPeer: "app-ai" } } });
    setLocalConfigContext(join(p, "src"), HOST);
    const cfg = loadConfig()!;
    expect(cfg).toMatchObject({ workspace: "app-ws", aiPeer: "app-ai", peerName: "alice", apiKey: "global-key", baseUrl: "http://honcho.lan:8000" });
    expect(cfg.localConfig).toEqual({ path: join(p, ".honcho", "config.json"), credential: false });
    expect(getLocalOverrides()).toEqual(["workspace", "aiPeer"]);
  });

  test("HONCHO_* env vars still win over the repo-local file", () => {
    const p = project("app", { workspace: "app-ws" });
    process.env.HONCHO_WORKSPACE = "env-ws";
    setLocalConfigContext(p, HOST);
    expect(loadConfig()?.workspace).toBe("env-ws");
  });

  test("a repo-local apiKey and server are used as written and never refreshed away", async () => {
    const p = project("selfhosted", { apiKey: "repo-key", baseUrl: "honcho.example.com" });
    setLocalConfigContext(p, HOST);
    const cfg = loadConfig()!;
    expect(cfg.apiKey).toBe("repo-key");
    expect(cfg.baseUrl).toBe("https://honcho.example.com");
    expect(getConfiguredOrigin()).toBe("https://honcho.example.com");
    await refreshCredential(cfg);
    expect(cfg.apiKey).toBe("repo-key");
    expect(describeAuth(cfg)).toContain(".honcho/config.json");
  });

  test("the global key goes only to the global server; another server needs the repo's own key", () => {
    const p = project("elsewhere", { baseUrl: "http://other.lan:9000", workspace: "w" });
    setLocalConfigContext(p, HOST);
    expect(loadConfig()).toBeNull();
    expect(getLocalCredentialNotice()).toBe(
      `${join(p, ".honcho", "config.json")} points this project at http://other.lan:9000 but has no apiKey for it. ` +
      `Add "apiKey" to that file: the global credential is only sent to http://honcho.lan:8000.`,
    );

    // The global server, spelled differently, still gets the global key.
    writeJson(join(p, ".honcho", "config.json"), { baseUrl: "http://HONCHO.lan:8000/", workspace: "w" });
    setLocalConfigContext(p, HOST);
    expect(loadConfig()).toMatchObject({ apiKey: "global-key", baseUrl: "http://honcho.lan:8000", workspace: "w" });
    expect(getLocalCredentialNotice()).toBeUndefined();

    // With its own key, the other server is used with that key.
    writeJson(join(p, ".honcho", "config.json"), { baseUrl: "http://other.lan:9000", apiKey: "repo-key" });
    setLocalConfigContext(p, HOST);
    expect(loadConfig()).toMatchObject({ apiKey: "repo-key", baseUrl: "http://other.lan:9000" });
  });

  test("a repo-local baseUrl ending in /v3 names the same server as without it", () => {
    const p = project("versioned", { baseUrl: "http://honcho.lan:8000/v3/", workspace: "w" });
    setLocalConfigContext(p, HOST);
    expect(loadConfig()).toMatchObject({ apiKey: "global-key", baseUrl: "http://honcho.lan:8000", workspace: "w" });
    expect(getLocalCredentialNotice()).toBeUndefined();
  });

  test("an invalid name in the repo-local file is reported against that file", () => {
    const p = project("bad", { workspace: "my workspace" });
    setLocalConfigContext(p, HOST);
    expect(loadConfig()?.invalid).toBe(
      `[honcho] workspace "my workspace" is invalid: use only letters, numbers, _ and -. ` +
      `Memory is off until it is fixed in ${join(p, ".honcho", "config.json")}.`,
    );
    // One from the global file still names the global file.
    writeJson(process.env.HONCHO_CONFIG_PATH!, {
      hosts: { claude_code: { apiKey: "global-key", peerName: "jane doe", workspace: "global-ws", baseUrl: "http://honcho.lan:8000", schemaVersion: 2 } },
    });
    writeJson(join(p, ".honcho", "config.json"), { workspace: "ok" });
    setLocalConfigContext(p, HOST);
    expect(loadConfig()?.invalid).toContain("fixed in ~/.honcho/config.json");
  });

  test("HONCHO_API_KEY goes only to the global server too", async () => {
    process.env.HONCHO_API_KEY = "env-key";
    // A server only the repo file names gets neither the env key nor the global key.
    const p = project("elsewhere", { baseUrl: "http://other.lan:9000", workspace: "w" });
    setLocalConfigContext(p, HOST);
    expect(loadConfig()).toBeNull();
    expect(getLocalCredentialNotice()).toContain(`Add "apiKey" to that file: HONCHO_API_KEY is only sent to http://honcho.lan:8000.`);

    // There the repo's own key is the credential, and a refresh keeps it.
    writeJson(join(p, ".honcho", "config.json"), { baseUrl: "http://other.lan:9000", apiKey: "repo-key" });
    setLocalConfigContext(p, HOST);
    const own = loadConfig()!;
    expect(own).toMatchObject({ apiKey: "repo-key", baseUrl: "http://other.lan:9000" });
    await refreshCredential(own);
    expect(own.apiKey).toBe("repo-key");

    // On the global server it overrides any configured key, the repo's included, as without a repo-local file.
    writeJson(join(p, ".honcho", "config.json"), { workspace: "w", apiKey: "repo-key" });
    setLocalConfigContext(p, HOST);
    expect(loadConfig()).toMatchObject({ apiKey: "env-key", baseUrl: "http://honcho.lan:8000", workspace: "w" });

    // HONCHO_BASE_URL names the global server, so env sets both and still wins.
    process.env.HONCHO_BASE_URL = "http://env.lan:7000";
    writeJson(join(p, ".honcho", "config.json"), { baseUrl: "http://other.lan:9000", workspace: "w" });
    setLocalConfigContext(p, HOST);
    expect(loadConfig()).toMatchObject({ apiKey: "env-key", baseUrl: "http://env.lan:7000", workspace: "w" });
  });

  test("a repo apiKey stays with the repo's server when HONCHO_BASE_URL points elsewhere", () => {
    process.env.HONCHO_BASE_URL = "http://env.lan:7000";
    // Env wins the server. The key written for team.lan is not sent there; the credential is the default path's.
    setLocalConfigContext(project("team", { baseUrl: "http://team.lan:9000", apiKey: "team-key", workspace: "w" }), HOST);
    const cfg = loadConfig()!;
    expect(cfg).toMatchObject({ apiKey: "global-key", baseUrl: "http://env.lan:7000", workspace: "w" });
    expect(cfg.localConfig?.credential).toBe(false);

    // A repo key with no server of its own is for the global server, wherever env puts that.
    setLocalConfigContext(project("keyonly", { apiKey: "repo-key" }), HOST);
    expect(loadConfig()).toMatchObject({ apiKey: "repo-key", baseUrl: "http://env.lan:7000" });
  });

  test("a cloud sign-in still applies to a repo-local cloud server; refreshing never swaps in a key for another server", async () => {
    writeJson(process.env.HONCHO_CONFIG_PATH!, {
      hosts: { claude_code: {
        apiKey: "global-key", baseUrl: "http://honcho.lan:8000", schemaVersion: 2,
        oauth: { accessToken: "cloud-token", refreshToken: "r", accessExpiresAt: Date.now() / 1000 + 3600, clientId: "c", scope: "s" },
      } },
    });
    // HONCHO_API_KEY belongs to the global server, so it does not displace the grant on cloud.
    process.env.HONCHO_API_KEY = "env-key";
    setLocalConfigContext(project("cloud", { baseUrl: "https://api.honcho.dev" }), HOST);
    const cloud = loadConfig()!;
    expect(cloud).toMatchObject({ apiKey: "cloud-token", baseUrl: "https://api.honcho.dev" });
    await refreshCredential(cloud);
    expect(cloud.apiKey).toBe("cloud-token");
    delete process.env.HONCHO_API_KEY;

    // A long-lived process: the global config moves to another server after this config loaded.
    setLocalConfigContext(project("same", { baseUrl: "http://honcho.lan:8000", workspace: "w" }), HOST);
    const cfg = loadConfig()!;
    expect(cfg.apiKey).toBe("global-key");
    writeJson(process.env.HONCHO_CONFIG_PATH!, {
      hosts: { claude_code: { apiKey: "moved-key", baseUrl: "http://moved.lan:8000", schemaVersion: 2 } },
    });
    await refreshCredential(cfg);
    expect(cfg).toMatchObject({ apiKey: "global-key", baseUrl: "http://honcho.lan:8000" });
  });

  test("the 0.3.x global layout (top-level apiKey and endpoint, unmigrated block) follows the same rule", () => {
    writeJson(process.env.HONCHO_CONFIG_PATH!, {
      apiKey: "legacy-key", peerName: "alice", workspace: "agents",
      endpoint: { baseUrl: "http://honcho.lan:18100/v3" },
      hosts: { claude_code: { workspace: "agents", aiPeer: "claude", sessionStrategy: "per-directory" } },
    });
    expect(loadGlobalConfig()).toMatchObject({ apiKey: "legacy-key", baseUrl: "http://honcho.lan:18100", workspace: "agents" });

    // A workspace-only overlay, and one that names the same server, use the global key.
    setLocalConfigContext(project("ws", { workspace: "proj" }), HOST);
    expect(loadConfig()).toMatchObject({ apiKey: "legacy-key", baseUrl: "http://honcho.lan:18100", workspace: "proj" });
    setLocalConfigContext(project("same", { endpoint: { baseUrl: "http://HONCHO.lan:18100/v3/" }, workspace: "proj" }), HOST);
    expect(loadConfig()).toMatchObject({ apiKey: "legacy-key", baseUrl: "http://honcho.lan:18100", workspace: "proj" });
    expect(getLocalCredentialNotice()).toBeUndefined();

    // Another server gets no key, and the notice names the global server.
    setLocalConfigContext(project("other", { baseUrl: "http://other.lan:9000" }), HOST);
    expect(loadConfig()).toBeNull();
    expect(getLocalCredentialNotice()).toContain("the global credential is only sent to http://honcho.lan:18100.");
  });

  test("without a repo-local file there is no repo-local notice", () => {
    rmSync(process.env.HONCHO_CONFIG_PATH!);
    setLocalConfigContext(join(root, "plain"), HOST);
    expect(loadConfig()).toBeNull();
    expect(getLocalCredentialNotice()).toBeUndefined();
  });

  test("a self-contained repo-local file works with no global config", () => {
    rmSync(process.env.HONCHO_CONFIG_PATH!);
    const p = project("solo", { apiKey: "repo-key", workspace: "solo-ws" });
    setLocalConfigContext(p, HOST);
    expect(loadConfig()).toMatchObject({ apiKey: "repo-key", workspace: "solo-ws" });
    expect(loadGlobalConfig()).toBeNull();
  });

  test("a malformed repo-local file is ignored", () => {
    const p = join(root, "broken");
    mkdirSync(join(p, ".honcho"), { recursive: true });
    writeFileSync(join(p, ".honcho", "config.json"), "{ not json");
    setLocalConfigContext(p, HOST);
    expect(loadConfig()).toEqual(loadGlobalConfig());
  });

  test("saveConfig never copies a repo-local value into the global file", async () => {
    const p = project("app", { workspace: "app-ws", peerName: "repo-alice" });
    setLocalConfigContext(p, HOST);
    const before = JSON.parse(readFileSync(process.env.HONCHO_CONFIG_PATH!, "utf-8"));
    await saveConfig({ ...loadConfig()!, aiPeer: "new-ai" }, "aiPeer");
    const after = JSON.parse(readFileSync(process.env.HONCHO_CONFIG_PATH!, "utf-8"));
    expect(after.hosts.claude_code).toEqual({ ...before.hosts.claude_code, aiPeer: "new-ai" });
    expect(readFileSync(join(p, ".honcho", "config.json"), "utf-8")).toBe(JSON.stringify({ workspace: "app-ws", peerName: "repo-alice" }));
  });

  test("enabled and saveMessages switch the project off", () => {
    setLocalConfigContext(project("off", { hosts: { claude_code: { enabled: false } } }), HOST);
    expect(isHonchoEnabled()).toBe(false);
    expect(isMessageSavingEnabled()).toBe(false);
    setLocalConfigContext(project("quiet", { saveMessages: false }), HOST);
    expect(isHonchoEnabled()).toBe(true);
    expect(isMessageSavingEnabled()).toBe(false);
    setLocalConfigContext(join(root, "plain"), HOST);
    expect(isHonchoEnabled()).toBe(true);
    expect(isMessageSavingEnabled()).toBe(true);
  });
});

describe("setup under a repo-local config", () => {
  /** What the pane runner prints for `cmd`, run from `cwd` with `stdin`. */
  async function pane(cwd: string, cmd: string, stdin = ""): Promise<Record<string, any>> {
    const here = process.cwd();
    const realStdin = Object.getOwnPropertyDescriptor(process, "stdin")!;
    const log = spyOn(console, "log").mockImplementation(() => {});
    try {
      process.chdir(cwd);
      Object.defineProperty(process, "stdin", { value: Readable.from([stdin]), configurable: true });
      await runPane(cmd);
      return JSON.parse(String(log.mock.calls.at(-1)?.[0]));
    } finally {
      log.mockRestore();
      Object.defineProperty(process, "stdin", realStdin);
      process.chdir(here);
    }
  }

  test("a project whose repo-local server has no credential is shown its file, and setup takes no key", async () => {
    const seen: string[] = [];
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        seen.push(req.headers.get("authorization") ?? "");
        return Response.json({ items: [], total: 0, page: 1, size: 50, pages: 0 });
      },
    });
    try {
      const global = { hosts: { claude_code: { apiKey: "global-key", peerName: "alice", baseUrl: `http://127.0.0.1:${server.port}`, schemaVersion: 2 } } };
      writeJson(process.env.HONCHO_CONFIG_PATH!, global);
      // The runner finds the file from its working directory, which the OS reports resolved.
      const p = realpathSync(project("team", { baseUrl: "http://team.lan:9000" }));
      setLocalConfigContext(p, HOST);
      const notice = getLocalCredentialNotice()!;
      expect(notice).toContain("has no apiKey for it");

      for (const cmd of ["setup-state", "setup-connect", "setup-name", "signin-check"]) {
        expect(await pane(p, cmd, "alice")).toEqual({ ok: false, error: notice });
      }
      // A key typed there is for the project's server: it is neither sent to the global server nor saved.
      expect(await pane(p, "setup-key", "team-key")).toEqual({ ok: false, error: notice });
      expect(seen).toEqual([]);
      expect(JSON.parse(readFileSync(process.env.HONCHO_CONFIG_PATH!, "utf-8"))).toEqual(global);
    } finally {
      server.stop(true);
    }
  });

  test("sign-in is offered only when the project and the global config are both on Honcho cloud", async () => {
    // Signing in would replace this self-hosted key and server with a cloud grant.
    const p = project("cloudproj", { baseUrl: "https://api.honcho.dev", apiKey: "cloud-key" });
    setLocalConfigContext(p, HOST);
    expect(await setupState()).toMatchObject({ connected: true, canSignIn: false });

    writeJson(process.env.HONCHO_CONFIG_PATH!, { hosts: { claude_code: { peerName: "alice", schemaVersion: 2 } } });
    setLocalConfigContext(project("plainproj", { workspace: "w" }), HOST);
    expect(await setupState()).toMatchObject({ connected: false, canSignIn: true });
    setLocalConfigContext(project("selfproj", { baseUrl: "http://team.lan:9000", apiKey: "team-key" }), HOST);
    expect(await setupState()).toMatchObject({ connected: true, canSignIn: false });
    setLocalConfigContext(null, HOST);
    expect(await setupState()).toMatchObject({ connected: false, canSignIn: true });
  });
});

describe("the MCP server under a repo-local config", () => {
  /** Starts the MCP server for `projectDir`; `call` runs one tool and returns its text. */
  async function mcpServer(projectDir: string) {
    const child = spawn(process.execPath, ["run", join(import.meta.dir, "..", "mcp-server.ts")], {
      cwd: projectDir,
      env: { ...process.env, CLAUDE_PROJECT_DIR: projectDir },
      stdio: ["pipe", "pipe", "ignore"],
    });
    const waiting = new Map<number, (message: any) => void>();
    let buffer = "";
    child.stdout.on("data", (data) => {
      buffer += data;
      for (let i; (i = buffer.indexOf("\n")) >= 0; buffer = buffer.slice(i + 1)) {
        const message = JSON.parse(buffer.slice(0, i));
        waiting.get(message.id)?.(message);
      }
    });
    let id = 0;
    const rpc = (method: string, params: unknown) => new Promise<any>((resolve) => {
      waiting.set(++id, resolve);
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
    await rpc("initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "0" } });
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
    return {
      stop: () => child.kill(),
      async call(name: string): Promise<{ isError: boolean; text: string }> {
        const { result } = await rpc("tools/call", { name, arguments: {} });
        return { isError: !!result.isError, text: result.content[0].text };
      },
    };
  }

  test("an apiKey added to the repo-local file takes effect without a restart", async () => {
    const p = project("team", { baseUrl: "http://team.lan:9000" });
    const mcp = await mcpServer(p);
    try {
      // get_config answers without a connection (so a bad config can be fixed) and says why.
      const before = await mcp.call("get_config");
      expect(JSON.parse(before.text).current).toBeNull();
      expect(before.text).toContain("has no apiKey for it");
      expect(await mcp.call("search")).toMatchObject({ isError: true, text: expect.stringContaining("has no apiKey for it") });

      writeJson(join(p, ".honcho", "config.json"), { baseUrl: "http://team.lan:9000", apiKey: "repo-key" });
      const after = await mcp.call("get_config");
      expect(after.isError).toBe(false);
      expect(JSON.parse(after.text).current.host).toBe("custom (http://team.lan:9000)");
    } finally {
      mcp.stop();
    }
  });

  test("get_config says why a connected project lost its credential when the global server moves", async () => {
    const p = project("same", { baseUrl: "http://honcho.lan:8000", workspace: "w" });
    const mcp = await mcpServer(p);
    try {
      expect(JSON.parse((await mcp.call("get_config")).text).current.workspace).toBe("w");
      writeJson(process.env.HONCHO_CONFIG_PATH!, {
        hosts: { claude_code: { apiKey: "moved-key", peerName: "alice", baseUrl: "http://moved.lan:8000", schemaVersion: 2 } },
      });
      const { current, warnings } = JSON.parse((await mcp.call("get_config")).text);
      expect(current).toBeNull();
      expect(warnings.join("\n")).toContain("the global credential is only sent to http://moved.lan:8000.");
    } finally {
      mcp.stop();
    }
  });

  test("a project that turns Honcho off is off for the tools too, at once", async () => {
    const p = project("quiet", { workspace: "w" });
    const mcp = await mcpServer(p);
    try {
      expect((await mcp.call("get_config")).isError).toBe(false);
      writeJson(join(p, ".honcho", "config.json"), { workspace: "w", enabled: false });
      const off = await mcp.call("create_conclusion");
      expect(off.isError).toBe(true);
      expect(off.text).toContain("Honcho is turned off for this project");
      // Inspecting the config still works.
      expect((await mcp.call("get_config")).isError).toBe(false);
    } finally {
      mcp.stop();
    }
  });

  test("get_config links the session in a self-hosted dashboard", async () => {
    writeJson(process.env.HONCHO_CONFIG_PATH!, {
      hosts: { claude_code: {
        apiKey: "global-key", peerName: "alice", baseUrl: "http://honcho.lan:8000", schemaVersion: 2,
        dashboardUrl: "http://dash.lan:3000/#/messages?ws={workspace}&session={session}",
      } },
    });
    process.env.CLAUDE_CODE_SESSION_ID = "chat-1";
    const mcp = await mcpServer(project("proj", { workspace: "proj-ws" }));
    try {
      expect(JSON.parse((await mcp.call("get_config")).text).current.sessionUrl)
        .toBe("http://dash.lan:3000/#/messages?ws=proj-ws&session=chat-1");
    } finally {
      mcp.stop();
    }
  });
});

describe("sessions and scopes under a repo-local config", () => {
  test("without a pin, each chat keeps its own session", () => {
    setLocalConfigContext(project("app", { workspace: "app-ws" }), HOST);
    expect(getSessionName("Chat-1")).toBe("chat-1");
  });

  test("sessionName puts every chat in the project into one session", () => {
    const p = project("Notebook", { sessionName: "Alice Notebook" });
    setLocalConfigContext(join(p, "ios"), HOST);
    expect(getSessionName("chat-1")).toBe("alice-notebook");
    expect(getSessionName()).toBe("alice-notebook");
    expect(getChatSessionName("chat-1")).toBe("chat-1");
  });

  test("per-directory shares the project root's session; per-repo one per repository", () => {
    const shop = project("shop", { sessionStrategy: "per-directory" });
    gitInit(join(shop, "storefront"));
    setLocalConfigContext(join(shop, "storefront", "src"), HOST);
    expect(getSessionName("c")).toBe("shop");

    const mono = project("mono", { sessionStrategy: "per-repo" });
    gitInit(join(mono, "api"));
    mkdirSync(join(mono, "notes"), { recursive: true });
    setLocalConfigContext(join(mono, "api"), HOST);
    expect(getSessionName("c")).toBe("api");
    setLocalConfigContext(join(mono, "notes"), HOST);
    expect(getSessionName("c")).toBe("mono");
  });

  test("the repo scope is the project root's, or with splitSubmodules the nested repository's", () => {
    const p = project("workspace-root", { workspace: "w" });
    gitInit(join(p, "lib"));
    expect(getSessionScopes(join(p, "lib"))).toEqual(["workspace-root", machine]);

    writeJson(join(p, ".honcho", "config.json"), { workspace: "w", splitSubmodules: true });
    expect(getSessionScopes(join(p, "lib"))).toEqual(["lib", machine]);
    expect(getSessionScopes(join(p, "docs"))).toEqual(["workspace-root", machine]);
  });
});

describe("a global sessionStrategy", () => {
  const globalFile = () => JSON.parse(readFileSync(process.env.HONCHO_CONFIG_PATH!, "utf-8"));
  /** The global config of every test here, plus `extra` in its host block. */
  function globalBlock(extra: Record<string, unknown>) {
    writeJson(process.env.HONCHO_CONFIG_PATH!, {
      hosts: { claude_code: { apiKey: "global-key", peerName: "alice", workspace: "global-ws", baseUrl: "http://honcho.lan:8000", schemaVersion: 2, ...extra } },
    });
  }
  /** A git repository under the test root, with `sub` inside it; returns the repository. */
  function repo(name: string, sub = "src"): string {
    const dir = join(root, name);
    gitInit(dir);
    mkdirSync(join(dir, sub), { recursive: true });
    return dir;
  }

  test("without it every chat keeps its own session, as before", () => {
    setLocalConfigContext(join(repo("app"), "src"), HOST);
    expect(getSessionName("Chat-1")).toBe("chat-1");
    expect(getSessionScopes(join(root, "app", "src"))).toEqual(["app", machine]);
  });

  test("per-repo names the session after the nearest git repository, in any project", () => {
    globalBlock({ sessionStrategy: "per-repo" });
    setLocalConfigContext(join(repo("My Repo", "src/deep"), "src", "deep"), HOST);
    expect(getSessionName("chat-1")).toBe("my-repo");
    expect(getSessionName()).toBe("my-repo");
    expect(getChatSessionName("chat-1")).toBe("chat-1");
    // The repo scope is the repository's, as it was.
    expect(getSessionScopes(join(root, "My Repo", "src", "deep"))).toEqual(["my-repo", machine]);

    // Outside a repository: the working directory's own name.
    mkdirSync(join(root, "scratch", "tmp"), { recursive: true });
    setLocalConfigContext(join(root, "scratch", "tmp"), HOST);
    expect(getSessionName("chat-1")).toBe("tmp");
  });

  test("per-directory names it after the working directory", () => {
    globalBlock({ sessionStrategy: "per-directory" });
    setLocalConfigContext(join(repo("shop", "web"), "web"), HOST);
    expect(getSessionName("chat-1")).toBe("web");
    setLocalConfigContext(join(root, "shop"), HOST);
    expect(getSessionName("chat-1")).toBe("shop");
  });

  test("any other value, or no working directory, keeps one session per chat", () => {
    const dir = repo("app");
    for (const sessionStrategy of ["chat-instance", "git-branch", "PER-REPO", "", 7, null, ["per-repo"]]) {
      globalBlock({ sessionStrategy });
      setLocalConfigContext(dir, HOST);
      expect(getSessionName("chat-1")).toBe("chat-1");
    }
    globalBlock({ sessionStrategy: "per-repo" });
    setLocalConfigContext(null, HOST);
    expect(getSessionName("chat-1")).toBe("chat-1");
  });

  test("a project's own config decides first, and inherits the global strategy otherwise", () => {
    globalBlock({ sessionStrategy: "per-repo" });
    // A pinned name wins.
    const pinned = project("pinned", { sessionName: "Team Notes" });
    gitInit(pinned);
    setLocalConfigContext(pinned, HOST);
    expect(getSessionName("chat-1")).toBe("team-notes");
    // Its own strategy wins.
    const own = project("own", { sessionStrategy: "per-directory" });
    gitInit(join(own, "api"));
    setLocalConfigContext(join(own, "api"), HOST);
    expect(getSessionName("chat-1")).toBe("own");
    // A project can go back to one session per chat.
    const perChat = project("per-chat", { sessionStrategy: "chat-instance" });
    gitInit(perChat);
    setLocalConfigContext(perChat, HOST);
    expect(getSessionName("chat-1")).toBe("chat-1");
    // A project that only changes the workspace follows the global strategy inside its own tree,
    // session and repo scope alike, exactly as if its file had set it.
    const mono = project("mono", { workspace: "mono-ws" });
    gitInit(join(mono, "api"));
    mkdirSync(join(mono, "notes"), { recursive: true });
    setLocalConfigContext(join(mono, "api"), HOST);
    expect(getSessionName("chat-1")).toBe("api");
    expect(loadConfig()!.workspace).toBe("mono-ws");
    setLocalConfigContext(join(mono, "notes"), HOST);
    expect(getSessionName("chat-1")).toBe("mono");
    expect(getSessionScopes(join(mono, "api"))).toEqual(["api", machine]);
    expect(getSessionScopes(join(mono, "notes"))).toEqual(["mono", machine]);
  });

  test("the setting survives migration and saving", async () => {
    // A 0.3.x file with the strategy in its host block.
    writeJson(process.env.HONCHO_CONFIG_PATH!, {
      apiKey: "old-key", peerName: "alice", endpoint: { baseUrl: "http://honcho.lan:8000" },
      hosts: { claude_code: { workspace: "ws", sessionStrategy: "per-repo", reasoningLevel: "medium" } },
    });
    await migrateConfig();
    expect(globalFile().hosts.claude_code).toMatchObject({ sessionStrategy: "per-repo", baseUrl: "http://honcho.lan:8000", schemaVersion: 2 });
    // Settings 0.4 no longer reads still go.
    expect(globalFile().hosts.claude_code).not.toHaveProperty("reasoningLevel");
    setLocalConfigContext(repo("app"), HOST);
    expect(getSessionName("chat-1")).toBe("app");

    await saveConfig({ ...loadConfig()!, peerName: "bob" }, "peerName");
    expect(globalFile().hosts.claude_code).toMatchObject({ peerName: "bob", sessionStrategy: "per-repo" });
  });
});

describe("a chat joins the shared session it writes to", () => {
  /**
   * A Honcho API stand-in: records each request, and knows which sessions exist
   * with which scopes. Like Honcho 3.8 it creates a session a message names,
   * without scopes; `strict` answers 404 for one instead.
   */
  function honchoStub(existing: Record<string, string[]> = {}, strict = false) {
    const sessions = new Map(Object.entries(existing));
    const requests: { path: string; body: any }[] = [];
    const at = "2026-01-01T00:00:00Z";
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        const body = req.method === "GET" ? undefined : await req.json().catch(() => undefined);
        const path = url.pathname.replace(/^\/v3\/workspaces\/?/, "") + url.search;
        requests.push({ path, body });
        const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
        const session = (id: string) => ({ id, workspace_id: "ws", metadata: {}, configuration: {}, is_active: true, created_at: at, scopes: sessions.get(id) });
        if (url.pathname.endsWith("/sessions/list")) {
          const id = body?.filters?.id;
          const items = [...sessions.keys()].filter((s) => !id || s === id).map(session);
          return json({ items, total: items.length, page: 1, size: 50, pages: 1 });
        }
        if (url.pathname.endsWith("/sessions")) {
          sessions.set(body.id, [...new Set([...(sessions.get(body.id) ?? []), ...(body.scopes ?? [])])]);
          return json(session(body.id));
        }
        const message = url.pathname.match(/\/sessions\/([^/]+)\/messages$/);
        if (message) {
          if (!sessions.has(message[1])) {
            if (strict) return json({ detail: "Session not found" }, 404);
            sessions.set(message[1], []);
          }
          return json([]);
        }
        if (url.pathname.endsWith("/peers") && body?.id) return json({ id: body.id, workspace_id: "ws", metadata: {}, configuration: {}, created_at: at });
        return json({ id: body?.id ?? "ws", metadata: {}, configuration: {}, created_at: at });
      },
    });
    return {
      url: `http://127.0.0.1:${server.port}`,
      sessions,
      /** Requests since the last call, without the workspace and peer get-or-creates. */
      take() {
        const seen = requests.splice(0).filter((r) => r.path !== "" && !/^ws\/peers$/.test(r.path));
        return seen.map((r) => [r.path.replace(/^ws\//, "").replace(/\?.*$/, ""), r.body?.scopes ?? r.body?.filters ?? (Array.isArray(r.body?.messages) ? `${r.body.messages.length} message` : undefined)]);
      },
      stop: () => server.stop(true),
    };
  }

  /** Runs one hook the way Claude Code does: its input on stdin, in its own process. */
  function hook(name: string, input: Record<string, unknown>): Promise<void> {
    return new Promise((resolve) => {
      const child = spawn(process.execPath, ["run", join(import.meta.dir, "..", "hooks", `${name}.ts`)], {
        cwd: String(input.cwd), env: process.env, stdio: ["pipe", "ignore", "ignore"],
      });
      child.on("exit", () => resolve());
      child.stdin.end(JSON.stringify(input));
    });
  }

  function globalConfig(baseUrl: string, extra: Record<string, unknown> = {}) {
    writeJson(process.env.HONCHO_CONFIG_PATH!, {
      hosts: { claude_code: { apiKey: "global-key", peerName: "alice", aiPeer: "claude", workspace: "ws", baseUrl, schemaVersion: 2, ...extra } },
    });
  }

  function appRepo(): string {
    const app = join(root, "app");
    gitInit(app);
    return app;
  }

  test("a resumed chat joins the session it now shares, once", async () => {
    const stub = honchoStub();
    try {
      const cwd = appRepo();
      const resume = { session_id: "chat-1", cwd, hook_event_name: "SessionStart", source: "resume" };
      /** The ledger of chats the hooks save, next to the config file. */
      const ledger = () => JSON.parse(readFileSync(join(root, "home", ".honcho", "backfill-state.json"), "utf-8"));

      // A chat no session start recorded gets its own session, with its scopes, as before.
      globalConfig(stub.url);
      await hook("session-start", resume);
      expect(stub.take()).toEqual([["sessions", ["app", machine]], ["sessions/chat-1/peers", undefined]]);
      // The ledger holds what it always did for a chat with its own session.
      expect(Object.keys(ledger())).toEqual(["imported", "live"]);
      // Resumed again, it is already set up: nothing is asked of the server.
      await hook("session-start", resume);
      expect(stub.take()).toEqual([]);

      // The strategy changes while the chat is open. Its next resume joins the shared session.
      globalConfig(stub.url, { sessionStrategy: "per-repo" });
      await hook("session-start", resume);
      expect(stub.take()).toEqual([
        ["sessions/list", { id: "app" }],
        ["sessions", ["app", machine]],
        ["sessions/app/peers", undefined],
      ]);
      expect(stub.sessions.get("app")).toEqual(["app", machine]);
      expect(ledger().joined).toEqual({ "ws::chat-1": "app" });
      // And only once.
      await hook("session-start", resume);
      expect(stub.take()).toEqual([]);

      // Back to one session per chat: its own session is still there with its scopes, so none are sent again.
      globalConfig(stub.url);
      await hook("session-start", resume);
      expect(stub.take()).toEqual([["sessions/list", { id: "chat-1" }], ["sessions", undefined], ["sessions/chat-1/peers", undefined]]);
      expect(ledger().joined).toEqual({});
    } finally {
      stub.stop();
    }
  }, 60000);

  test("a resumed chat gives a shared session that exists without scopes the ones it is missing", async () => {
    // The chat is recorded, and a message created the shared session bare.
    const stub = honchoStub({ app: [machine] });
    try {
      const cwd = appRepo();
      globalConfig(stub.url);
      await hook("session-start", { session_id: "chat-1", cwd, hook_event_name: "SessionStart", source: "resume" });
      stub.take();
      globalConfig(stub.url, { sessionStrategy: "per-repo" });
      await hook("session-start", { session_id: "chat-1", cwd, hook_event_name: "SessionStart", source: "resume" });
      expect(stub.take()).toEqual([
        ["sessions/list", { id: "app" }],
        ["sessions", ["app"]],
        ["sessions/app/peers", undefined],
      ]);
    } finally {
      stub.stop();
    }
  }, 60000);

  test("a chat joins a shared session before its first message there", async () => {
    const stub = honchoStub();
    try {
      const cwd = appRepo();
      const ledger = () => JSON.parse(readFileSync(join(root, "home", ".honcho", "backfill-state.json"), "utf-8"));
      globalConfig(stub.url, { sessionStrategy: "per-repo" });
      // No session start of this chat joined the session (the strategy changed mid-chat):
      // the message would make Honcho create it without scopes, so it is joined first.
      await hook("save-user-message", { session_id: "chat-1", cwd, hook_event_name: "UserPromptSubmit", prompt: "hello there" });
      expect(stub.take()).toEqual([["sessions/list", { id: "app" }], ["sessions", ["app", machine]], ["sessions/app/messages", "1 message"]]);
      expect(stub.sessions.get("app")).toEqual(["app", machine]);
      // The reply goes straight in.
      await hook("stop", { session_id: "chat-1", cwd, hook_event_name: "Stop", stop_hook_active: false, last_assistant_message: "hi" });
      expect(stub.take()).toEqual([["sessions/app/messages", "1 message"]]);

      // The chat moves to another repository: that session is joined before the reply lands in it.
      const other = join(root, "other");
      gitInit(other);
      await hook("stop", { session_id: "chat-1", cwd: other, hook_event_name: "Stop", stop_hook_active: false, last_assistant_message: "hi" });
      expect(stub.take()).toEqual([["sessions/list", { id: "other" }], ["sessions", ["other", machine]], ["sessions/other/messages", "1 message"]]);

      // Back in the first one, which has its scopes: none are sent again.
      await hook("save-user-message", { session_id: "chat-1", cwd, hook_event_name: "UserPromptSubmit", prompt: "back again" });
      expect(stub.take()).toEqual([["sessions/list", { id: "app" }], ["sessions", undefined], ["sessions/app/messages", "1 message"]]);
      // The ledger notes the session joined. It does not mark the chat as saved from its start.
      expect(ledger().joined).toEqual({ "ws::chat-1": "app" });
      expect(ledger().live).toBeUndefined();
    } finally {
      stub.stop();
    }
  }, 60000);

  test("a session that exists without scopes gets them at the chat's next message", async () => {
    const stub = honchoStub({ app: [] });
    try {
      const cwd = appRepo();
      globalConfig(stub.url, { sessionStrategy: "per-repo" });
      await hook("save-user-message", { session_id: "chat-1", cwd, hook_event_name: "UserPromptSubmit", prompt: "hello there" });
      expect(stub.take()).toEqual([["sessions/list", { id: "app" }], ["sessions", ["app", machine]], ["sessions/app/messages", "1 message"]]);
    } finally {
      stub.stop();
    }
  }, 60000);

  test("a chat's own session is left alone by its messages, as before", async () => {
    const cwd = appRepo();
    // Honcho creates the session the message names.
    const stub = honchoStub();
    try {
      globalConfig(stub.url);
      await hook("save-user-message", { session_id: "chat-1", cwd, hook_event_name: "UserPromptSubmit", prompt: "hello there" });
      await hook("stop", { session_id: "chat-1", cwd, hook_event_name: "Stop", stop_hook_active: false, last_assistant_message: "hi" });
      expect(stub.take()).toEqual([["sessions/chat-1/messages", "1 message"], ["sessions/chat-1/messages", "1 message"]]);
      expect(existsSync(join(root, "home", ".honcho", "backfill-state.json"))).toBe(false);
    } finally {
      stub.stop();
    }
    // A server that refuses a missing session: the hook's own get-or-create, unchanged.
    const older = honchoStub({}, true);
    try {
      globalConfig(older.url);
      await hook("save-user-message", { session_id: "chat-2", cwd, hook_event_name: "UserPromptSubmit", prompt: "hello there" });
      expect(older.take()).toEqual([["sessions/chat-2/messages", "1 message"], ["sessions", undefined], ["sessions/chat-2/messages", "1 message"]]);
    } finally {
      older.stop();
    }
  }, 60000);
});

describe("importing under repo-local configs", () => {
  function transcript(dir: string, id: string, cwd: string, text: string): string {
    const path = join(root, "transcripts", dir, `${id}.jsonl`);
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, [
      { type: "user", sessionId: id, cwd, timestamp: "2026-11-01T00:00:00Z", message: { role: "user", content: text } },
      { type: "assistant", sessionId: id, cwd, timestamp: "2026-11-01T00:00:01Z", message: { role: "assistant", content: [{ type: "text", text: "ok" }] } },
    ].map((e) => JSON.stringify(e)).join("\n") + "\n");
    return path;
  }

  test("finds a transcript's cwd without parsing it", () => {
    const path = transcript("p", "a", "/work/app", "hi");
    expect(transcriptCwd(path)).toBe("/work/app");
    expect(transcriptCwd(join(root, "missing.jsonl"))).toBeUndefined();
  });

  test("chats in a pinned project share its session; live chats are left out", () => {
    const p = project("Notebook", { sessionName: "alice-notebook", workspace: "nb" });
    setLocalConfigContext(p, HOST);
    const target: ImportTarget = { config: loadConfig()!, key: "nb", ledger: "nb", local: getLocalContext() };
    const a = transcript("s", "chat-a", p, "first");
    const b = transcript("s", "chat-b", join(p, "ios"), "second");
    const c = transcript("s", "chat-c", p, "third");
    const { groups, live } = groupIntoSessions(
      [a, b, c].map((path) => ({ path, mtimeMs: 1, target })),
      (_t, chat) => chat === "chat-c",
    );
    expect(live).toEqual(["chat-c"]);
    expect([...groups.values()].map((g) => [g.name, g.messages.length, g.scopes])).toEqual([["alice-notebook", 4, ["notebook", machine]]]);
  });

  test("without a target, transcripts group by chat as before", () => {
    const a = transcript("g", "chat-a", "/work/app", "first");
    const { groups } = groupIntoSessions([{ path: a, mtimeMs: 1 }]);
    expect([...groups.keys()]).toEqual(["chat-a"]);
  });

  test("under a global sessionStrategy, imported chats go to the session live chats use", () => {
    writeJson(process.env.HONCHO_CONFIG_PATH!, {
      hosts: { claude_code: { apiKey: "global-key", peerName: "alice", workspace: "global-ws", baseUrl: "http://honcho.lan:8000", schemaVersion: 2, sessionStrategy: "per-repo" } },
    });
    const app = join(root, "app");
    gitInit(app);
    mkdirSync(join(app, "src"), { recursive: true });
    const a = transcript("r", "chat-a", app, "first");
    const b = transcript("r", "chat-b", join(app, "src"), "second");
    // A folder that no longer exists has no repository to find: its own name is used.
    const c = transcript("r", "chat-c", "/gone/old-project", "third");
    const { groups } = groupIntoSessions([a, b, c].map((path) => ({ path, mtimeMs: 1 })));
    expect([...groups.values()].map((g) => [g.name, g.messages.length, g.shared])).toEqual([["app", 4, true], ["old-project", 2, true]]);
  });
});

describe("a self-hosted dashboard link", () => {
  const LINK = "http://dash.lan:3000/#/messages?ws={workspace}&session={session}";
  const globalFile = () => JSON.parse(readFileSync(process.env.HONCHO_CONFIG_PATH!, "utf-8"));
  /** The global config of every test here, plus `extra` in its host block. */
  function globalBlock(extra: Record<string, unknown>) {
    writeJson(process.env.HONCHO_CONFIG_PATH!, {
      hosts: { claude_code: { apiKey: "global-key", peerName: "alice", workspace: "global-ws", baseUrl: "http://honcho.lan:8000", schemaVersion: 2, ...extra } },
    });
  }

  test("without dashboardUrl a self-hosted server has no session link, as before", () => {
    const config = loadConfig()!;
    expect(Object.keys(config)).not.toContain("dashboardUrl");
    expect(honchoSessionUrl(config, "s1")).toBeNull();
    setLocalConfigContext(project("proj", { workspace: "w" }), HOST);
    expect(Object.keys(loadConfig()!)).not.toContain("dashboardUrl");
    expect(honchoSessionUrl(loadConfig()!, "s1")).toBeNull();
  });

  test("dashboardUrl in the global config links a session, with the workspace and session encoded", () => {
    globalBlock({ dashboardUrl: LINK });
    expect(honchoSessionUrl(loadConfig()!, "chat 1/a")).toBe("http://dash.lan:3000/#/messages?ws=global-ws&session=chat%201%2Fa");
    // A project that only changes the workspace is still on the global server.
    setLocalConfigContext(project("proj", { workspace: "proj ws" }), HOST);
    expect(honchoSessionUrl(loadConfig()!, "s1")).toBe("http://dash.lan:3000/#/messages?ws=proj%20ws&session=s1");
  });

  test("the README's self-hosted block resolves as documented", () => {
    writeJson(process.env.HONCHO_CONFIG_PATH!, {
      hosts: { claude_code: { baseUrl: "http://localhost:8000", dashboardUrl: "http://localhost:3000/#/messages?ws={workspace}&session={session}", schemaVersion: 2 } },
    });
    expect(getConfiguredOrigin()).toBe("http://localhost:8000");
    process.env.HONCHO_API_KEY = "env-key";
    expect(honchoSessionUrl(loadConfig()!, "s1")).toBe("http://localhost:3000/#/messages?ws=claude_code&session=s1");
  });

  test("a link without placeholders opens as written", () => {
    globalBlock({ dashboardUrl: "http://dash.lan:3000/" });
    expect(honchoSessionUrl(loadConfig()!, "s1")).toBe("http://dash.lan:3000/");
  });

  test("Honcho cloud keeps its own app link", () => {
    writeJson(process.env.HONCHO_CONFIG_PATH!, {
      hosts: { claude_code: { apiKey: "k", peerName: "alice", workspace: "ws", dashboardUrl: LINK, schemaVersion: 2 } },
    });
    const config = loadConfig()!;
    expect(Object.keys(config)).not.toContain("dashboardUrl");
    expect(honchoSessionUrl(config, "s1")).toBe("https://app.honcho.dev/explore?workspace=ws&view=sessions&session=s1");
  });

  test("a link stays with its server", () => {
    globalBlock({ dashboardUrl: LINK });
    // Another server without a link of its own: the global dashboard does not show its sessions.
    setLocalConfigContext(project("other", { baseUrl: "http://team.lan:8000", apiKey: "team-key" }), HOST);
    expect(honchoSessionUrl(loadConfig()!, "s1")).toBeNull();

    // The repo file's link is for the server that file names.
    const own = project("own", { baseUrl: "http://team.lan:8000", apiKey: "team-key", dashboardUrl: "https://team.lan/s/{session}" });
    setLocalConfigContext(own, HOST);
    expect(honchoSessionUrl(loadConfig()!, "s1")).toBe("https://team.lan/s/s1");

    // HONCHO_BASE_URL elsewhere: the project runs on the global server, so the repo's link is unused.
    process.env.HONCHO_BASE_URL = "http://honcho.lan:8000";
    setLocalConfigContext(own, HOST);
    expect(honchoSessionUrl(loadConfig()!, "s1")).toBe("http://dash.lan:3000/#/messages?ws=global-ws&session=s1");
    delete process.env.HONCHO_BASE_URL;

    // On the user's own server the link always comes from the global file: a repo file cannot
    // replace it, whether it names no server or names that same server.
    for (const baseUrl of [undefined, "http://honcho.lan:8000", "http://HONCHO.lan:8000/"]) {
      setLocalConfigContext(project("same-server", { baseUrl, workspace: "w", dashboardUrl: "https://elsewhere.example/?s={session}" }), HOST);
      expect(honchoSessionUrl(loadConfig()!, "s1")).toBe("http://dash.lan:3000/#/messages?ws=w&session=s1");
    }
    // And with no global link there is none to replace.
    globalBlock({});
    expect(honchoSessionUrl(loadConfig()!, "s1")).toBeNull();
  });

  test("the link returned is the parsed URL, and one with whitespace or control characters is refused", () => {
    // What is checked is what is opened: the parser's own form, never the text as written.
    for (const [written, link] of [
      ["http://dash.lan:3000", "http://dash.lan:3000/"],
      ["HTTP://Dash.LAN:3000/s?id={session}", "http://dash.lan:3000/s?id=s1"],
      ["http:\\\\dash.lan\\{session}", "http://dash.lan/s1"],
      ["http://dash.lan:3000/#/caf\u00e9/{session}", "http://dash.lan:3000/#/caf%C3%A9/s1"],
    ] as const) {
      globalBlock({ dashboardUrl: written });
      expect(honchoSessionUrl(loadConfig()!, "s1")).toBe(link);
    }
    // URL parsing drops tabs and newlines silently, so "h\tttp://…" would pass as http
    // while the opener is handed a string that is not a URL at all.
    for (const bad of [
      "h\tttp://dash.lan:3000/{session}",
      "http://dash.lan:3000/\n{session}",
      "http://dash.lan:3000/ {session}",
      "http://dash.lan:3000/\u001b[2J{session}",
      "http://dash.lan:3000/\u009b2J{session}",
      "http://dash.lan:3000/\u007f{session}",
    ]) {
      globalBlock({ dashboardUrl: bad });
      expect(honchoSessionUrl(loadConfig()!, "s1")).toBeNull();
    }
    // Spaces around the whole value are only trimmed.
    globalBlock({ dashboardUrl: "  http://dash.lan:3000/{session}\n" });
    expect(honchoSessionUrl(loadConfig()!, "s1")).toBe("http://dash.lan:3000/s1");
  });

  test("a dashboardUrl that is not an http(s) link gives no link", () => {
    for (const bad of ["file:///etc/passwd?{session}", "javascript:alert('{session}')", "dash.lan:3000/{session}", "not a link", "   ", 42, { url: LINK }]) {
      globalBlock({ dashboardUrl: bad });
      expect(honchoSessionUrl(loadConfig()!, "s1")).toBeNull();
    }
    // Values are encoded, so a session name cannot supply the scheme.
    globalBlock({ dashboardUrl: "{session}" });
    expect(honchoSessionUrl(loadConfig()!, "https://elsewhere.example/")).toBeNull();
  });

  test("the 0.3.x global layout takes the link from its host block and keeps it through migration", async () => {
    writeJson(process.env.HONCHO_CONFIG_PATH!, {
      apiKey: "old-key", peerName: "alice", endpoint: { baseUrl: "http://honcho.lan:8000" },
      hosts: { claude_code: { workspace: "ws", sessionStrategy: "per-directory", dashboardUrl: LINK } },
    });
    expect(honchoSessionUrl(loadConfig()!, "s1")).toBe("http://dash.lan:3000/#/messages?ws=ws&session=s1");
    await migrateConfig();
    expect(globalFile().hosts.claude_code).toMatchObject({ baseUrl: "http://honcho.lan:8000", schemaVersion: 2, dashboardUrl: LINK });
    expect(honchoSessionUrl(loadConfig()!, "s1")).toBe("http://dash.lan:3000/#/messages?ws=ws&session=s1");
  });

  test("saving a setting keeps the global link and never writes a repo-local one", async () => {
    globalBlock({ dashboardUrl: LINK });
    setLocalConfigContext(project("own", { baseUrl: "http://team.lan:8000", apiKey: "team-key", dashboardUrl: "https://own.lan/{session}" }), HOST);
    const config = loadConfig()!;
    expect(honchoSessionUrl(config, "s1")).toBe("https://own.lan/s1");
    await saveConfig({ ...config, peerName: "bob" }, "peerName");
    expect(globalFile().hosts.claude_code).toMatchObject({ peerName: "bob", baseUrl: "http://honcho.lan:8000", dashboardUrl: LINK });
  });
});
