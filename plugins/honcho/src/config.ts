import { homedir } from "os";
import { join, dirname } from "path";
import { fileURLToPath } from "url";
import { existsSync, readFileSync } from "fs";
import {
  checkConfig,
  claudeHonchoReader,
  configPath,
  effectiveBlock,
  ensureFreshCredential,
  migrateHost,
  pickCredential,
  readConfigFile,
  resolveConfig,
  saveHost,
  telemetryHeaders,
  DEFAULT_BASE_URL,
  type Credential,
  type Env,
  type LegacyReader,
} from "@honcho-ai/harness-plugin-core";

/**
 * How 0.3.4 and earlier read the file; an unmigrated block is read and migrated
 * through it. A setting already in the block is kept where that reader has none:
 * a block someone wrote by hand in the current shape (`baseUrl`, `peerName`) but
 * without `schemaVersion` would otherwise lose it on the first start.
 */
const LEGACY: LegacyReader = (file, host) => {
  const old = claudeHonchoReader(file, host);
  const block = file.hosts?.[host];
  if (!block || typeof block !== "object") return old;
  const kept = { ...old };
  for (const key of ["apiKey", "peerName", "workspace", "aiPeer", "baseUrl"] as const) {
    if (kept[key] === undefined && typeof block[key] === "string" && block[key]) kept[key] = block[key];
  }
  return kept;
};

export function sanitizeForSessionName(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9-_]/g, "-");
}

// ============================================
// Host Detection
// ============================================

export type HonchoHost = "cursor" | "claude_code" | "obsidian";

let _detectedHost: HonchoHost | null = null;

export function setDetectedHost(host: HonchoHost): void {
  _detectedHost = host;
}

export function getDetectedHost(): HonchoHost {
  return _detectedHost ?? "claude_code";
}

export function detectHost(stdinInput?: Record<string, unknown>): HonchoHost {
  // Explicit env var override (used by install scripts and external tooling)
  const envHost = process.env.HONCHO_HOST;
  if (envHost === "cursor" || envHost === "claude_code" || envHost === "obsidian") return envHost;

  if (stdinInput?.cursor_version) return "cursor";
  // Cursor sets CURSOR_PROJECT_DIR for child processes (incl. Claude Code inside Cursor)
  if (process.env.CURSOR_PROJECT_DIR) return "cursor";
  return "claude_code";
}

const DEFAULT_WORKSPACE: Record<HonchoHost, string> = {
  "cursor": "cursor",
  "claude_code": "claude_code",
  "obsidian": "obsidian",
};

const DEFAULT_AI_PEER: Record<HonchoHost, string> = {
  "cursor": "cursor",
  "claude_code": "claude",
  "obsidian": "honcho",
};

// Stdin cache: entry points read stdin once via initHook(),
// handlers consume from cache via getCachedStdin().
let _stdinText: string | null = null;

export function cacheStdin(text: string): void {
  _stdinText = text;
}

export function getCachedStdin(): string | null {
  return _stdinText;
}

/** Runtime-agnostic stdin read (hooks run under bun in dev, node when bundled). */
export async function readStdinText(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf-8");
}

/**
 * Shared hook entry point initialization.
 * Reads stdin once, caches it, detects host, and exits early for unsupported hosts.
 * Must be called at the top of every hook entry point before the handler.
 */
export async function initHook(): Promise<void> {
  const stdinText = await readStdinText();
  cacheStdin(stdinText);
  let input: Record<string, unknown> = {};
  try { input = JSON.parse(stdinText || "{}"); } catch { process.exit(0); }
  if (input.cursor_version) process.exit(0);
  setDetectedHost(detectHost(input));
}

// ============================================
// Config (~/.honcho/config.json, read and written through harness-plugin-core)
// ============================================

/** Resolved runtime config consumed by all other code. */
export interface HonchoCLAUDEConfig {
  /** The user's peer name */
  peerName: string;
  /** Honcho API key or OAuth access token, whichever pickCredential chose */
  apiKey: string;
  /** Where apiKey came from, and the state of an OAuth grant */
  auth?: Omit<Credential, "token"> & { host: string };
  workspace: string;
  aiPeer: string;
  /** Honcho API origin (Honcho cloud unless the host block sets baseUrl) */
  baseUrl: string;
  /** Set when a name Honcho would reject is configured: the line to show the user. */
  invalid?: string;
}

/** What Honcho accepts as a workspace or peer id. */
const NAME_PATTERN = /^[A-Za-z0-9_-]+$/;

/** Why `value` can't be used as `field` (workspace, peerName, aiPeer), or undefined if it can. */
export function invalidName(field: string, value: string): string | undefined {
  if (NAME_PATTERN.test(value)) return undefined;
  return `${field} "${value}" is invalid: use only letters, numbers, _ and -`;
}

/** One line for the user when the config names a workspace or peer Honcho rejects. */
export function configProblem(config: Pick<HonchoCLAUDEConfig, "workspace" | "peerName" | "aiPeer">): string | undefined {
  const problems = (["workspace", "peerName", "aiPeer"] as const)
    .map((field) => invalidName(field, config[field]))
    .filter(Boolean);
  if (!problems.length) return undefined;
  return `[honcho] ${problems.join("; ")}. Memory is off until it is fixed in ~/.honcho/config.json.`;
}

export function getConfigPath(): string {
  return configPath();
}

export function getConfigDir(): string {
  return dirname(configPath());
}

export function configExists(): boolean {
  return existsSync(configPath());
}

/** The version in the nearest `.claude-plugin/plugin.json` at or above `dir`, else "unknown". */
export function findPluginVersion(dir: string): string {
  for (let d = dir; ; d = dirname(d)) {
    try {
      const version = (JSON.parse(readFileSync(join(d, ".claude-plugin", "plugin.json"), "utf-8")) as { version?: unknown }).version;
      if (typeof version === "string" && version) return version;
    } catch {
      // Not here; try the parent
    }
    if (dirname(d) === d) return "unknown";
  }
}

/**
 * The plugin's own version, read from plugin.json — the same source the
 * version-check script uses. Returns "unknown" when the manifest can't be
 * located, so callers never advertise a stale hardcoded number.
 */
export function getPluginVersion(): string {
  // CLAUDE_PLUGIN_ROOT when the host sets it; otherwise the nearest manifest above
  // this module, which sits at a different depth in each bundle (dist/, dist/skills/).
  const root = process.env.CLAUDE_PLUGIN_ROOT;
  const fromRoot = root ? findPluginVersion(root) : "unknown";
  return fromRoot !== "unknown" ? fromRoot : findPluginVersion(dirname(fileURLToPath(import.meta.url)));
}

/** `HONCHO_ENDPOINT` from 0.3.4 and earlier as a base URL: `local` is a local Honcho, a URL is used as is. */
function legacyEndpoint(value: string | undefined): string | undefined {
  if (value === "local") return "http://localhost:8000";
  if (value?.startsWith("http")) return value.replace(/\/v3\/?$/, "");
  return undefined;
}

/**
 * Env vars that 0.3.4 and earlier read only when there was no config file:
 * `HONCHO_ENDPOINT` for the server and `HONCHO_CLAUDE_PEER` (`HONCHO_CURSOR_PEER`
 * for Cursor) for the AI peer. Each stands in for its newer var while that var
 * is unset and this host's block has neither that setting nor a credential of
 * its own, so a config file someone set up still wins, as it did then.
 * Returns newer var → [old var, value].
 */
export function legacyEnv(host: HonchoHost = getDetectedHost()): Record<string, [string, string]> {
  const env = process.env;
  const peerVar = host === "cursor" ? "HONCHO_CURSOR_PEER" : "HONCHO_CLAUDE_PEER";
  // [newer var, the block setting it fills, old var, value]
  const candidates: [string, string, string, string | undefined][] = [
    ["HONCHO_BASE_URL", "baseUrl", "HONCHO_ENDPOINT", legacyEndpoint(env.HONCHO_ENDPOINT)],
    ["HONCHO_AI_PEER", "aiPeer", peerVar, env[peerVar] || undefined],
  ];
  const set = candidates.filter(([newVar, , , value]) => value && !env[newVar]);
  if (!set.length) return {};
  const block = effectiveBlock(readConfigFile(), host, LEGACY);
  if (block.apiKey || block.oauth) return {};
  return Object.fromEntries(
    set.filter(([, setting]) => !block[setting]).map(([newVar, , oldVar, value]) => [newVar, [oldVar, value as string]])
  );
}

/** process.env, with the `legacyEnv` vars standing in for their newer names. */
function honchoEnv(host: HonchoHost): Env {
  const legacy = Object.entries(legacyEnv(host));
  if (!legacy.length) return process.env;
  return { ...process.env, ...Object.fromEntries(legacy.map(([k, [, value]]) => [k, value])) };
}

/**
 * The Honcho base URL without trailing slashes or a trailing `/v3`: the SDK adds
 * the version segment to every path, so `https://api.honcho.dev/v3/` is Honcho cloud.
 * A path prefix (a server behind a reverse proxy at `/honcho`) is kept.
 */
export function normalizeHonchoBaseUrl(url: string): string {
  return url.replace(/\/+$/, "").replace(/\/v3$/, "").replace(/\/+$/, "");
}

function resolveHost(host: HonchoHost) {
  const cfg = resolveConfig(readConfigFile(), {
    host,
    env: honchoEnv(host),
    defaults: { workspace: DEFAULT_WORKSPACE[host], aiPeer: DEFAULT_AI_PEER[host] },
    legacy: LEGACY,
  });
  return { ...cfg, baseUrl: normalizeHonchoBaseUrl(cfg.baseUrl) };
}

/**
 * False when `logging: false` or `HONCHO_LOGGING=false` (from 0.3.4 and earlier)
 * turned the logs in ~/.honcho off. Read as those versions read it: the env var,
 * then hosts.<host> (also spelled with `-`, which migration leaves in place
 * beside the new block), then the top level.
 */
export function isLoggingEnabled(host: HonchoHost = getDetectedHost()): boolean {
  if (process.env.HONCHO_LOGGING === "false") return false;
  const file = readConfigFile();
  const hosts = file.hosts && typeof file.hosts === "object" ? file.hosts : {};
  const own = [hosts[host], hosts[host.replace(/_/g, "-")]]
    .map((block) => (block && typeof block === "object" ? block.logging : undefined))
    .find((v) => v !== undefined);
  return (own ?? file.logging) !== false;
}

/** This host's config, or null when it has no credential. */
export function loadConfig(host: HonchoHost = getDetectedHost()): HonchoCLAUDEConfig | null {
  const cfg = resolveHost(host);
  const cred = pickCredential(readConfigFile(), { host, baseUrl: cfg.baseUrl, env: honchoEnv(host), legacy: LEGACY });
  if (!cred) return null;
  const { token, ...authState } = cred;
  const config: HonchoCLAUDEConfig = {
    apiKey: token,
    auth: { ...authState, host },
    peerName: cfg.peerName,
    workspace: cfg.workspace,
    aiPeer: cfg.aiPeer,
    baseUrl: cfg.baseUrl,
  };
  const invalid = configProblem(config);
  return invalid ? { ...config, invalid } : config;
}

/**
 * Write this host's settings to its block. Values that only came from env
 * vars, and defaults, are not written, except `field`: the setting the user
 * just set is always written, even while an env var overrides it.
 */
export async function saveConfig(
  config: HonchoCLAUDEConfig,
  field?: "peerName" | "workspace" | "aiPeer" | "baseUrl",
): Promise<void> {
  const host = getDetectedHost();
  const env = honchoEnv(host);
  const write = (key: typeof field, envVar: string) => key === field || !env[envVar];
  const patch: Record<string, string | undefined> = {};
  if (write("peerName", "HONCHO_PEER_NAME")) patch.peerName = config.peerName;
  if (write("workspace", "HONCHO_WORKSPACE")) patch.workspace = config.workspace === DEFAULT_WORKSPACE[host] ? undefined : config.workspace;
  if (write("aiPeer", "HONCHO_AI_PEER")) patch.aiPeer = config.aiPeer === DEFAULT_AI_PEER[host] ? undefined : config.aiPeer;
  if (write("baseUrl", "HONCHO_BASE_URL")) patch.baseUrl = config.baseUrl === DEFAULT_BASE_URL ? undefined : config.baseUrl;
  await saveHost(configPath(), host, patch, LEGACY);
}

/** Set or clear this host's API key (setup pane). */
export async function saveHostApiKey(key: string | undefined): Promise<void> {
  await saveHost(configPath(), getDetectedHost(), { apiKey: key }, LEGACY);
}

/** The API origin this plugin targets, even when no credential is configured yet. */
export function getConfiguredOrigin(host: HonchoHost = getDetectedHost()): string {
  return resolveHost(host).baseUrl;
}

/** Problems in the config file that affect this host. */
export function getConfigIssues(host: HonchoHost = getDetectedHost()): string[] {
  return checkConfig(readConfigFile())
    .filter((i) => i.path === "schemaVersion" || (i.path === "hosts" && i.message.includes(host)))
    .map((i) => i.message);
}

/**
 * Keys this plugin wrote to its block in earlier versions and no longer reads.
 * Not `logging`: that stays as an off switch (see isLoggingEnabled).
 */
const DEAD_HOST_KEYS = [
  "sessionStrategy", "sessionPeerPrefix", "sessions", "injection", "contextRefresh", "messageUpload",
  "reasoningLevel", "statusline", "saveToolUse", "saveGitEvents", "redactPatterns", "rememberTool",
  "observationMode", "saveMessages", "enabled", "globalOverride", "linkedHosts",
];

/**
 * Move an older config's settings into this host's block (top-level apiKey,
 * peerName, baseUrl; old key names; dead keys). Leaves the top level and other
 * hosts alone. Returns a one-line notice when it changed something.
 */
export async function migrateConfig(host: HonchoHost = getDetectedHost()): Promise<string | undefined> {
  try {
    const changed = await migrateHost(configPath(), host, DEAD_HOST_KEYS, LEGACY);
    if (changed.length) return `[honcho] Moved your Honcho settings into hosts.${host} in ~/.honcho/config.json.`;
  } catch {
    // Never block a session on this; the next one tries again.
  }
  return undefined;
}

export function getClaudeSettingsPath(): string {
  return join(homedir(), ".claude", "settings.json");
}

/** Honcho session for a Claude Code chat: the Claude Code session id itself.
 *  Hooks pass hookInput.session_id; the MCP server and skills read
 *  CLAUDE_CODE_SESSION_ID, which Claude Code sets for its child processes. */
export function getSessionName(sessionId?: string): string | null {
  const id = sessionId || process.env.CLAUDE_CODE_SESSION_ID;
  return id ? sanitizeForSessionName(id) : null;
}

/** Host keys present in the config file. */
export function getKnownHosts(): string[] {
  const hosts = readConfigFile().hosts;
  return hosts && typeof hosts === "object" ? Object.keys(hosts) : [];
}

export interface HonchoClientOptions {
  apiKey: string;
  baseURL: string;
  workspaceId: string;
  timeout?: number;
  maxRetries?: number;
  defaultHeaders?: Record<string, string>;
}

/**
 * Refresh an OAuth access token that is near expiry and put the result in
 * config.apiKey. A no-op for API keys. Every refresh supersedes the previous
 * access token, so long-lived callers run this before each batch of requests
 * instead of holding on to a token.
 */
export async function refreshCredential(config: HonchoCLAUDEConfig): Promise<void> {
  const host = config.auth?.host ?? getDetectedHost();
  const cred = await ensureFreshCredential({ path: configPath(), host, baseUrl: config.baseUrl, env: honchoEnv(host as HonchoHost), legacy: LEGACY });
  if (!cred) return;
  const { token, ...authState } = cred;
  config.apiKey = token;
  config.auth = { ...authState, host };
}

/** One line describing which credential is in use, for status output. */
export function describeAuth(config: HonchoCLAUDEConfig): string {
  const a = config.auth;
  const expiry = () => {
    if (!a?.expiresAt) return "";
    const mins = Math.round((a.expiresAt - Date.now() / 1000) / 60);
    return mins > 0 ? ` (token refreshes in ${mins}m)` : " (token expired)";
  };
  switch (a?.source) {
    case "env": return "HONCHO_API_KEY env var";
    case "oauth": return `signed in with Honcho${expiry()}`;
    default: return "API key";
  }
}

/** A user-facing notice when the OAuth sign-in needs attention, else undefined. */
export function getAuthNotice(config: HonchoCLAUDEConfig): string | undefined {
  if (config.auth?.reauthRequired) {
    return "[honcho] Your Honcho sign-in has expired. Run /honcho setup to sign in again.";
  }
  return undefined;
}

/** The SDK's baseURL: the server's base URL as configured; the SDK adds `/v3`. */
export function getHonchoBaseUrl(config: HonchoCLAUDEConfig): string {
  return normalizeHonchoBaseUrl(config.baseUrl ?? DEFAULT_BASE_URL);
}

/** Client identity headers (`X-Honcho-Host`, `X-Honcho-Plugin`) for telemetry attribution. */
export function getTelemetryHeaders(host: HonchoHost = getDetectedHost()): Record<string, string> {
  return telemetryHeaders({
    host: host.replace(/_/g, "-"),
    plugin: "claude-honcho",
    pluginVersion: getPluginVersion(),
  });
}

export function getHonchoClientOptions(config: HonchoCLAUDEConfig): HonchoClientOptions {
  return {
    apiKey: config.apiKey,
    baseURL: getHonchoBaseUrl(config),
    workspaceId: config.workspace,
    timeout: 120000,
    maxRetries: 1,
    defaultHeaders: getTelemetryHeaders(),
  };
}

/** Whether the config targets Honcho cloud, the API app.honcho.dev shows. */
export function isProductionEndpoint(config: HonchoCLAUDEConfig): boolean {
  return normalizeHonchoBaseUrl(config.baseUrl) === DEFAULT_BASE_URL;
}

export function getEndpointInfo(config: HonchoCLAUDEConfig): { type: string; url: string } {
  return { type: isProductionEndpoint(config) ? "production" : "custom", url: normalizeHonchoBaseUrl(config.baseUrl) };
}
