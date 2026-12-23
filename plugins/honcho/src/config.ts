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
import { getContextCwd, getLocalContext, isTrackedByGit, setLocalConfigContext, sharedSessionName, type LocalContext } from "./local-config.js";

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

  // Repo-local .honcho/config.json for this hook's working directory (none: no-op),
  // found from the same cwd the handlers use.
  const roots = input.workspace_roots;
  const text = (v: unknown) => (typeof v === "string" ? v : "");
  const cwd = text(Array.isArray(roots) ? roots[0] : undefined) || text(input.cwd) || process.cwd();
  setLocalConfigContext(cwd, getDetectedHost());
  // A project that turned Honcho off: no hook does anything there.
  if (!isHonchoEnabled()) process.exit(0);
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
  /** Link to a session in a self-hosted dashboard, set only off Honcho cloud (see dashboardLink). */
  dashboardUrl?: string;
  /** Set when a repo-local .honcho/config.json overlaid this config (see local-config.ts). */
  localConfig?: {
    path: string;
    /** The credential is the repo-local file's apiKey (never refreshed or written back). */
    credential: boolean;
  };
}

/** What Honcho accepts as a workspace or peer id. */
const NAME_PATTERN = /^[A-Za-z0-9_-]+$/;

/** Why `value` can't be used as `field` (workspace, peerName, aiPeer), or undefined if it can. */
export function invalidName(field: string, value: string): string | undefined {
  if (NAME_PATTERN.test(value)) return undefined;
  return `${field} "${value}" is invalid: use only letters, numbers, _ and -`;
}

/**
 * One line for the user when the config names a workspace or peer Honcho rejects.
 * `file` is where the setting is fixed: a repo-local config names its own path.
 */
export function configProblem(
  config: Pick<HonchoCLAUDEConfig, "workspace" | "peerName" | "aiPeer">,
  file = "~/.honcho/config.json",
): string | undefined {
  const problems = (["workspace", "peerName", "aiPeer"] as const)
    .map((field) => invalidName(field, config[field]))
    .filter(Boolean);
  if (!problems.length) return undefined;
  return `[honcho] ${problems.join("; ")}. Memory is off until it is fixed in ${file}.`;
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

/**
 * This host's config, or null when it has no credential. A repo-local
 * .honcho/config.json registered for this process overlays the global one.
 */
export function loadConfig(host: HonchoHost = getDetectedHost()): HonchoCLAUDEConfig | null {
  return loadConfigFor(getLocalContext(), host);
}

/** loadConfig() under a given repo-local config (null: the global config alone). */
export function loadConfigFor(local: LocalContext | null, host: HonchoHost = getDetectedHost()): HonchoCLAUDEConfig | null {
  return local ? loadLocalConfig(host, local) : loadGlobalConfig(host);
}

/** This host's config from ~/.honcho/config.json alone, ignoring any repo-local config. */
export function loadGlobalConfig(host: HonchoHost = getDetectedHost()): HonchoCLAUDEConfig | null {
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
    ...dashboardLink(host, cfg.baseUrl, null),
  };
  const invalid = configProblem(config);
  return invalid ? { ...config, invalid } : config;
}

/**
 * Write this host's settings to its block. Values that only came from env
 * vars, and defaults, are not written, except `field`: the setting the user
 * just set is always written, even while an env var overrides it.
 * A value that came from a repo-local config is never written to the global file.
 */
export async function saveConfig(
  config: HonchoCLAUDEConfig,
  field?: "peerName" | "workspace" | "aiPeer" | "baseUrl",
): Promise<void> {
  const host = getDetectedHost();
  config = withoutLocalValues(config, host);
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
  const local = getLocalContext();
  return local ? localSettingsFor(host, local).baseUrl : resolveHost(host).baseUrl;
}

/** Problems in the config file that affect this host. */
export function getConfigIssues(host: HonchoHost = getDetectedHost()): string[] {
  return checkConfig(readConfigFile())
    .filter((i) => i.path === "schemaVersion" || (i.path === "hosts" && i.message.includes(host)))
    .map((i) => i.message);
}

/**
 * Keys this plugin wrote to its block in earlier versions and no longer reads.
 * Not `logging`: that stays as an off switch (see isLoggingEnabled). Not
 * `sessionStrategy` either: two of its values are read again (see globalSessionStrategy).
 */
const DEAD_HOST_KEYS = [
  "sessionPeerPrefix", "sessions", "injection", "contextRefresh", "messageUpload",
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
  // A repo-local config, or the global sessionStrategy, can put chats into one shared session.
  const shared = sharedSessionName(getLocalContext(), getContextCwd(), getDetectedHost());
  if (shared) return sanitizeForSessionName(shared);
  return getChatSessionName(sessionId);
}

/** The Honcho session name of the Claude Code chat itself, ignoring any repo-local pin. */
export function getChatSessionName(sessionId?: string): string | null {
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
  // A repo-local apiKey is the credential as written; the global grant must not replace it.
  if (config.localConfig?.credential) return;
  const host = config.auth?.host ?? getDetectedHost();
  const hostEnv = honchoEnv(host as HonchoHost);
  const env = config.localConfig ? credentialEnv(hostEnv, host as HonchoHost, config.baseUrl) : hostEnv;
  const cred = await ensureFreshCredential({ path: configPath(), host, baseUrl: config.baseUrl, env, legacy: LEGACY });
  if (!cred) return;
  // Under a repo-local server, never swap in a global key that belongs to another server.
  if (config.localConfig && !globalCredentialFits(cred, host as HonchoHost, config.baseUrl)) return;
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
  if (config.localConfig?.credential) return `API key from ${config.localConfig.path}`;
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

// ============================================
// Self-hosted dashboard link
// ============================================

/**
 * `{ dashboardUrl }` for the server at `baseUrl`, or `{}` so a config without
 * one is exactly what it was. The setting is `dashboardUrl` in this host's
 * block: a link to a session in the user's own dashboard, with `{workspace}`
 * and `{session}` placeholders. Honcho cloud has its app, so none applies there.
 *
 * A link stays with its server, as a key does. On the global server it always
 * comes from the global file: a repository cannot change where the user's own
 * sessions link to, even by naming that same server. A repo-local file's link
 * is only for a server of the project's own, one its `baseUrl` names that is
 * not the global server (which the project then reaches with its own apiKey).
 */
function dashboardLink(host: HonchoHost, baseUrl: string, local: LocalContext | null): { dashboardUrl?: string } {
  if (baseUrl === DEFAULT_BASE_URL) return {};
  if (baseUrl !== resolveHost(host).baseUrl) {
    const own = local?.settings.baseUrl === baseUrl ? local.settings.dashboardUrl : undefined;
    return own ? { dashboardUrl: own } : {};
  }
  const saved: unknown = effectiveBlock(readConfigFile(), host, LEGACY).dashboardUrl;
  return typeof saved === "string" && saved.trim() ? { dashboardUrl: saved.trim() } : {};
}

/**
 * The link to `sessionName` in a self-hosted dashboard: the config's
 * `dashboardUrl` with `{workspace}` and `{session}` filled in, URL-encoded.
 * Null when none is set or it is not an http(s) URL.
 *
 * The link is printed, and handed to the system's opener, which reads anything
 * that is not a URL as a file path, and a repo-local file can supply it. So the
 * parsed URL is what is returned, never the text as written: URL parsing drops
 * tabs and newlines, and a value could otherwise pass as http here and reach
 * the opener as something else. Whitespace and control characters are refused.
 */
export function dashboardSessionUrl(config: HonchoCLAUDEConfig, sessionName: string): string | null {
  const template = config.dashboardUrl;
  if (!template || /[\s\u0000-\u001f\u007f-\u009f]/.test(template)) return null;
  try {
    const url = new URL(template
      .replaceAll("{workspace}", encodeURIComponent(config.workspace))
      .replaceAll("{session}", encodeURIComponent(sessionName)));
    return url.protocol === "http:" || url.protocol === "https:" ? url.href : null;
  } catch {
    return null;
  }
}

// ============================================
// Repo-local config overlay (see local-config.ts)
// ============================================

type OverlayField = "peerName" | "workspace" | "aiPeer" | "baseUrl";
const OVERLAY_FIELDS: readonly OverlayField[] = ["peerName", "workspace", "aiPeer", "baseUrl"];
const OVERLAY_ENV: Record<OverlayField, string> = {
  peerName: "HONCHO_PEER_NAME",
  workspace: "HONCHO_WORKSPACE",
  aiPeer: "HONCHO_AI_PEER",
  baseUrl: "HONCHO_BASE_URL",
};

/**
 * This host's settings with a repo-local config on top. Precedence, highest
 * first: HONCHO_* env var, the repo-local file, the global file, defaults.
 */
function localSettingsFor(host: HonchoHost, local: LocalContext): Record<OverlayField, string> {
  const env = honchoEnv(host);
  const global = resolveHost(host);
  const out = {} as Record<OverlayField, string>;
  for (const key of OVERLAY_FIELDS) {
    out[key] = env[OVERLAY_ENV[key]] ? global[key] : local.settings[key] ?? global[key];
  }
  return out;
}

/**
 * `env` as credentials are read from it for `baseUrl`. HONCHO_API_KEY belongs to
 * the global server (the one resolved without a repo-local file), like the
 * global file's apiKey, so for any other server it is left out.
 */
function credentialEnv(env: Env, host: HonchoHost, baseUrl: string): Env {
  return !env.HONCHO_API_KEY || baseUrl === resolveHost(host).baseUrl ? env : { ...env, HONCHO_API_KEY: undefined };
}

/**
 * Whether a credential picked from ~/.honcho/config.json may be sent to
 * `baseUrl`. Its API key goes only to the server it was saved for, as
 * saveHost() drops the key when the server changes. pickCredential() returns an
 * OAuth grant only for Honcho cloud, and credentialEnv() offers HONCHO_API_KEY
 * only for the global server. Both base URLs are normalized.
 */
function globalCredentialFits(cred: Credential, host: HonchoHost, baseUrl: string): boolean {
  return cred.source !== "apiKey" || baseUrl === resolveHost(host).baseUrl;
}

/** loadConfig() for a project with a repo-local config. */
function loadLocalConfig(host: HonchoHost, local: LocalContext): HonchoCLAUDEConfig | null {
  const settings = localSettingsFor(host, local);
  const env = credentialEnv(honchoEnv(host), host, settings.baseUrl);
  // A credential is only sent to the server it belongs to. The repo's own apiKey
  // belongs to the server the file names (the global one when it names none), so
  // HONCHO_BASE_URL pointing elsewhere leaves it unused. On the global server
  // HONCHO_API_KEY overrides it, as it overrides any configured key. Otherwise the
  // global credential, if it belongs to the server in use: a repo-local baseUrl
  // naming another server needs its own apiKey.
  const repoKey = settings.baseUrl === (local.settings.baseUrl ?? resolveHost(host).baseUrl) && local.settings.apiKey;
  const ownKey = !env.HONCHO_API_KEY && repoKey;
  const cred: Credential | null = ownKey
    ? { token: ownKey, source: "apiKey" }
    : pickCredential(readConfigFile(), { host, baseUrl: settings.baseUrl, env, legacy: LEGACY });
  if (!cred) return null;
  if (!ownKey && !globalCredentialFits(cred, host, settings.baseUrl)) return null;
  const { token, ...authState } = cred;
  const config: HonchoCLAUDEConfig = {
    apiKey: token,
    auth: { ...authState, host },
    ...settings,
    ...dashboardLink(host, settings.baseUrl, local),
    localConfig: { path: local.path, credential: !!ownKey },
  };
  // A name the repo-local file set is fixed there; one from the global file, there.
  const fromLocal = (["workspace", "peerName", "aiPeer"] as const).some(
    (key) => local.settings[key] !== undefined && settings[key] === local.settings[key] && invalidName(key, settings[key]),
  );
  const invalid = configProblem(config, fromLocal ? local.path : undefined);
  return invalid ? { ...config, invalid } : config;
}

/**
 * `config` with every value that came from the repo-local config put back to
 * its global value, so saveConfig() never copies a project's override into
 * ~/.honcho/config.json. A value the caller changed is kept.
 */
function withoutLocalValues(config: HonchoCLAUDEConfig, host: HonchoHost): HonchoCLAUDEConfig {
  const local = getLocalContext();
  if (!local) return config;
  const global = resolveHost(host);
  const out = { ...config };
  for (const key of OVERLAY_FIELDS) {
    const own = local.settings[key];
    if (own !== undefined && out[key] === own) out[key] = global[key];
  }
  delete out.localConfig;
  return out;
}

/**
 * Why this project has no credential, when its repo-local config points at a
 * server other than the global one without an apiKey of its own; else undefined.
 */
export function getLocalCredentialNotice(host: HonchoHost = getDetectedHost()): string | undefined {
  const local = getLocalContext();
  if (!local || loadLocalConfig(host, local)) return undefined;
  const { baseUrl } = localSettingsFor(host, local);
  const globalUrl = resolveHost(host).baseUrl;
  if (baseUrl === globalUrl) return undefined;
  const held = honchoEnv(host).HONCHO_API_KEY ? "HONCHO_API_KEY" : "the global credential";
  return `${local.path} points this project at ${baseUrl} but has no apiKey for it. ` +
    `Add "apiKey" to that file: ${held} is only sent to ${globalUrl}.`;
}

/**
 * What this project's repo-local config does that the user should see at
 * session start: it sends the project's memory to a server other than the
 * global one, or it is tracked by git. Undefined when neither applies.
 */
export function getLocalConfigNotice(config: HonchoCLAUDEConfig, host: HonchoHost = getDetectedHost()): string | undefined {
  const local = getLocalContext();
  if (!local) return undefined;
  const notes: string[] = [];
  const globalUrl = resolveHost(host).baseUrl;
  if (config.baseUrl !== globalUrl) {
    notes.push(`[honcho] ${local.path} sends this project's memory to ${config.baseUrl}, not ${globalUrl}.`);
  }
  if (isTrackedByGit(local.path)) {
    notes.push(`[honcho] ${local.path} is tracked by git. Keep it out of the repository: add .honcho/ to .gitignore.`);
  }
  return notes.length ? notes.join("\n") : undefined;
}

/** The API origin of ~/.honcho/config.json alone, ignoring any repo-local config. */
export function getGlobalOrigin(host: HonchoHost = getDetectedHost()): string {
  return resolveHost(host).baseUrl;
}

/** Settings this project's repo-local config overrides (empty without one). */
export function getLocalOverrides(): OverlayField[] {
  const local = getLocalContext();
  return local ? OVERLAY_FIELDS.filter((k) => local.settings[k] !== undefined) : [];
}

/** False when this project's repo-local config sets `enabled: false`. */
export function isHonchoEnabled(): boolean {
  return getLocalContext()?.settings.enabled !== false;
}

/** False when this project's repo-local config sets `saveMessages: false` (or `enabled: false`). */
export function isMessageSavingEnabled(): boolean {
  const s = getLocalContext()?.settings;
  return s?.enabled !== false && s?.saveMessages !== false;
}

/**
 * False when `outline: false` is set, in this project's repo-local config or in
 * this host's block of the global file. The repo-local value wins, so a project
 * can also turn the outline back on.
 */
export function isOutlineEnabled(host: HonchoHost = getDetectedHost()): boolean {
  const saved: unknown = effectiveBlock(readConfigFile(), host, LEGACY).outline;
  return (getLocalContext()?.settings.outline ?? saved) !== false;
}
