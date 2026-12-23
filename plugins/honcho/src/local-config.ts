/**
 * Repo-local config overlay.
 *
 * A repository may hold `.honcho/config.json`, with the same shape as the
 * global `~/.honcho/config.json` (a `hosts.<host>` block or flat fields). Its
 * settings override the global ones for every working directory under that
 * repository, so a project can keep its memory in its own workspace without
 * putting credentials in the repo.
 *
 * Everything here is additive: with no repo-local file found, every function
 * returns null/undefined and config resolution is exactly the global one.
 * The plugin only ever reads the repo-local file; it never writes it.
 *
 * Leaf module (node builtins + harness-plugin-core only) so config.ts and
 * git.ts can both import it without an import cycle.
 */
import { execFileSync } from "child_process";
import { existsSync, readFileSync, statSync } from "fs";
import { homedir } from "os";
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from "path";
import { claudeHonchoReader, configPath, effectiveBlock, normalizeBaseUrl, readConfigFile } from "@honcho-ai/harness-plugin-core";

/** Settings a repo-local file can set. Everything is optional; unset falls back to the global config. */
export interface LocalSettings {
  workspace?: string;
  peerName?: string;
  aiPeer?: string;
  baseUrl?: string;
  apiKey?: string;
  /** Link to a session in the dashboard of a server of this project's own: `baseUrl` here, not the global server (see dashboardLink in config.ts). */
  dashboardUrl?: string;
  /** Put every chat under this project into one Honcho session with this name. */
  sessionName?: string;
  /**
   * `per-repo`: one session per git repository under the project (worktrees
   * and submodules by their own directory). `per-directory`: one session for
   * the project root. Anything else: one session per chat. Unset (with no
   * `sessionName`), the global config's `sessionStrategy` applies.
   */
  sessionStrategy?: string;
  /** Give each git repository nested in the project (a submodule) its own repo scope / session. */
  splitSubmodules?: boolean;
  /** `false` turns the plugin off for this project: no hooks run and nothing is uploaded. */
  enabled?: boolean;
  /** `false` keeps this project's messages out of Honcho (live and on import). */
  saveMessages?: boolean;
  /** Whether session start loads the workspace outline (see isOutlineEnabled in config.ts). */
  outline?: boolean;
}

/** A repo-local config found for a working directory. */
export interface LocalContext {
  /** The `.honcho` directory holding the file. */
  dir: string;
  /** Its `config.json`. */
  path: string;
  /** The project root: the directory holding `.honcho/`. */
  root: string;
  /** The working directory it was found from. */
  cwd: string;
  settings: LocalSettings;
}

const isObj = (v: unknown): v is Record<string, any> => v !== null && typeof v === "object" && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim() : undefined);
const bool = (v: unknown): boolean | undefined => (typeof v === "boolean" ? v : undefined);

/** `endpoint` as 0.3.x wrote it: `{ baseUrl }` (with or without /v3) or `{ environment: "local" }`. */
function legacyEndpoint(v: unknown): string | undefined {
  if (!isObj(v)) return undefined;
  const url = str(v.baseUrl)?.replace(/\/v3\/?$/, "");
  return url ?? (v.environment === "local" ? "http://localhost:8000" : undefined);
}

/**
 * Settings for `host` from a parsed repo-local file. The host block wins over
 * the flat top-level field; unknown keys and wrongly typed values are ignored.
 */
export function readLocalSettings(file: unknown, host: string): LocalSettings {
  const f = isObj(file) ? file : {};
  const hosts = isObj(f.hosts) ? f.hosts : {};
  const found = hosts[host] ?? hosts[host.replace(/_/g, "-")] ?? hosts[host.replace(/-/g, "_")];
  const block = isObj(found) ? found : {};
  const pick = (key: string) => (block[key] !== undefined ? block[key] : f[key]);

  const baseUrl = str(block.baseUrl) ?? legacyEndpoint(block.endpoint) ?? str(f.baseUrl) ?? legacyEndpoint(f.endpoint);
  const settings: LocalSettings = {
    workspace: str(pick("workspace")),
    peerName: str(pick("peerName")),
    aiPeer: str(pick("aiPeer")),
    // Without a trailing /v3, as config.ts's normalizeHonchoBaseUrl reads the global
    // file, so the same server compares equal whichever way either file spells it.
    baseUrl: baseUrl ? normalizeBaseUrl(baseUrl).replace(/\/v3$/, "") || undefined : undefined,
    apiKey: str(pick("apiKey")),
    dashboardUrl: str(pick("dashboardUrl")),
    sessionName: str(pick("sessionName")),
    sessionStrategy: str(pick("sessionStrategy")),
    splitSubmodules: bool(pick("splitSubmodules")),
    enabled: bool(pick("enabled")),
    saveMessages: bool(pick("saveMessages")),
    outline: bool(pick("outline")),
  };
  for (const k of Object.keys(settings) as (keyof LocalSettings)[]) {
    if (settings[k] === undefined) delete settings[k];
  }
  return settings;
}

/**
 * The nearest `.honcho` directory holding a `config.json` at or above
 * `startCwd`, or null. The search stops below the home directory, so neither
 * the global config's own directory nor anything above home is a match, and
 * a file owned by another user is skipped, as git skips a repository another
 * user owns: a shared folder such as /tmp cannot route someone else's memory.
 */
export function findLocalConfigDir(startCwd: string): string | null {
  try {
    const globalFile = resolve(configPath());
    const home = resolve(process.env.HOME || homedir());
    let dir = resolve(startCwd);
    for (let i = 0; i < 128; i++) {
      if (dir === home) break;
      const candidate = join(dir, ".honcho", "config.json");
      if (resolve(candidate) !== globalFile && existsSync(candidate) && ownedByUser(candidate)) {
        return join(dir, ".honcho");
      }
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  } catch {
    // Unreadable path: no repo-local config.
  }
  return null;
}

/** Whether `path` belongs to the user running the plugin (always true where there are no uids). */
function ownedByUser(path: string): boolean {
  const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
  return uid === undefined || statSync(path).uid === uid;
}

/**
 * Whether git tracks the repo-local file at `path`. The file can name a server
 * and hold its key, so it belongs in .gitignore, never in the repository.
 */
export function isTrackedByGit(path: string): boolean {
  try {
    execFileSync("git", ["ls-files", "--error-unmatch", "--", join(basename(dirname(path)), basename(path))], {
      cwd: dirname(dirname(path)),
      stdio: "ignore",
      timeout: 3000,
    });
    return true;
  } catch {
    // Not in a repository, not tracked, or no git.
    return false;
  }
}

/** The repo-local config for `cwd`, or null when there is none or it isn't valid JSON. */
export function localContextFor(cwd: string | null | undefined, host: string): LocalContext | null {
  if (!cwd) return null;
  const dir = findLocalConfigDir(cwd);
  if (!dir) return null;
  const path = join(dir, "config.json");
  try {
    const file = JSON.parse(readFileSync(path, "utf-8"));
    const settings = readLocalSettings(file, host);
    // The global strategy is the default for a project that names no session of
    // its own: it then names sessions and scopes exactly as if the file had set it.
    if (!settings.sessionName && !settings.sessionStrategy) {
      const inherited = globalSessionStrategy(host);
      if (inherited) settings.sessionStrategy = inherited;
    }
    return { dir, path, root: dirname(dir), cwd: resolve(cwd), settings };
  } catch {
    // Malformed: ignore it, as before this file existed.
    return null;
  }
}

// The working directory this process runs for (a hook's cwd, the MCP server's
// launch directory, a pane runner's session cwd), registered once at startup.
let _context: LocalContext | null = null;
let _cwd: string | null = null;

/** Register the working directory whose repo-local config applies to this process. */
export function setLocalConfigContext(cwd: string | null | undefined, host: string): void {
  _context = localContextFor(cwd, host);
  _cwd = cwd ? resolve(cwd) : null;
}

/** The working directory registered for this process, or null. */
export function getContextCwd(): string | null {
  return _cwd;
}

/** The repo-local config registered for this process, or null. */
export function getLocalContext(): LocalContext | null {
  return _context;
}

/**
 * The nearest directory at or above `cwd` that is a git repository (a `.git`
 * file or directory: worktrees and submodules use a file), never above `stop`.
 * Null when there is none, or when `cwd` is outside `stop`.
 */
export function findNearestGitRoot(cwd: string, stop?: string): string | null {
  try {
    let dir = resolve(cwd);
    const boundary = stop ? resolve(stop) : parse(dir).root;
    const rel = relative(boundary, dir);
    if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return null;
    for (let i = 0; i < 128; i++) {
      if (existsSync(join(dir, ".git"))) return dir;
      if (dir === boundary) break;
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  } catch {
    // Unreadable path: no repository.
  }
  return null;
}

function splitsByRepo(ctx: LocalContext): boolean {
  return ctx.settings.splitSubmodules === true || ctx.settings.sessionStrategy === "per-repo";
}

/**
 * The directory that names `cwd`'s project for scopes: the project root, or
 * with `splitSubmodules` / `per-repo` the nearest git repository inside it.
 */
export function projectAnchorDir(ctx: LocalContext, cwd: string = ctx.cwd): string {
  return splitsByRepo(ctx) ? findNearestGitRoot(cwd, ctx.root) ?? ctx.root : ctx.root;
}

/**
 * The directory whose repository scope a session in `cwd` joins, or null when
 * no repo-local config covers `cwd` (then the scope is the cwd's own repository).
 */
export function projectScopeDir(cwd: string, host: string): string | null {
  const ctx = localContextFor(cwd, host);
  return ctx ? projectAnchorDir(ctx, cwd) : null;
}

/** How the global config's `sessionStrategy` names a session that chats share. */
export type SessionStrategy = "per-repo" | "per-directory";

/**
 * `sessionStrategy` from this host's block of the global config, for every
 * project that names no session of its own; undefined (one session per chat)
 * when it is unset or any other value. 0.3.x had it with more values; 0.4.0
 * dropped it, and these two are read again.
 */
export function globalSessionStrategy(host: string): SessionStrategy | undefined {
  try {
    const value: unknown = effectiveBlock(readConfigFile(), host, claudeHonchoReader).sessionStrategy;
    return value === "per-repo" || value === "per-directory" ? value : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The session every chat in `cwd` shares, unsanitized, or null for one session
 * per chat. A repo-local config decides for its project (its own `sessionName`
 * or `sessionStrategy`, else the global strategy it inherited). Without one the
 * global strategy names it: `per-repo` after the nearest git repository at or
 * above `cwd` (the directory itself outside a repository), `per-directory`
 * after `cwd`.
 */
export function sharedSessionName(ctx: LocalContext | null, cwd: string | null | undefined, host: string): string | null {
  if (ctx) return localSessionName(ctx, cwd ?? undefined);
  const strategy = globalSessionStrategy(host);
  if (!strategy || !cwd) return null;
  const dir = resolve(cwd);
  return basename(strategy === "per-repo" ? findNearestGitRoot(dir) ?? dir : dir);
}

/**
 * The session every chat in `cwd` shares under this repo-local config, unsanitized,
 * or null for the default of one session per chat.
 */
export function localSessionName(ctx: LocalContext | null, cwd?: string): string | null {
  if (!ctx) return null;
  const s = ctx.settings;
  if (s.sessionName) return s.sessionName;
  if (s.sessionStrategy === "per-repo" || s.sessionStrategy === "per-directory") {
    return basename(projectAnchorDir(ctx, cwd ?? ctx.cwd));
  }
  return null;
}
