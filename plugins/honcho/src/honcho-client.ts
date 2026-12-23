import { Honcho, type Session } from "@honcho-ai/sdk";
import { getHonchoClientOptions, refreshCredential, type HonchoCLAUDEConfig, type HonchoClientOptions } from "./config.js";

/**
 * A Honcho client whose requests keep the base URL's path. The SDK resolves its
 * absolute paths (`/v3/...`) against the base URL, which drops a prefix such as
 * `/honcho` for a server behind a reverse proxy; this puts it back.
 */
export function newHonchoClient(options: HonchoClientOptions): Honcho {
  const honcho = new Honcho(options);
  const prefix = new URL(options.baseURL).pathname.replace(/\/+$/, "");
  if (!prefix) return honcho;
  const http = honcho.http as unknown as { buildURL(path: string, query?: unknown): string };
  const buildURL = http.buildURL.bind(http);
  http.buildURL = (path, query) => {
    const url = new URL(buildURL(path, query));
    if (url.pathname !== prefix && !url.pathname.startsWith(`${prefix}/`)) url.pathname = prefix + url.pathname;
    return url.toString();
  };
  return honcho;
}

/** Build a Honcho client after refreshing an OAuth token that is near expiry. */
export async function createHonchoClient(
  config: HonchoCLAUDEConfig,
  overrides: Partial<HonchoClientOptions> = {}
): Promise<Honcho> {
  // The SDK rejects such a name with a raw validation error; say which one instead.
  if (config.invalid) throw new Error(config.invalid);
  await refreshCredential(config);
  return newHonchoClient({ ...getHonchoClientOptions(config), ...overrides });
}

/** Honcho's own words, with the link to fix it, when it refused a request for lack of credits (402). */
export function outOfCredits(error: unknown): string | undefined {
  const { status, message } = (error ?? {}) as { status?: number; message?: string };
  if (status !== 402) return undefined;
  return (message ?? "").replace(/^Payment required:\s*/, "") || "The Honcho account is out of credits.";
}

/**
 * Get or create a session, joining `scopes` when given. A chat's own session
 * joins them when it is created. A session that a repo-local config shares
 * between chats can already hold messages, and sending scopes for such a
 * session again queues a backfill of all of them, so it joins only the scopes
 * it is not in yet.
 */
export async function openSession(honcho: Honcho, name: string, scopes?: string[], shared = false): Promise<Session> {
  if (!scopes) return honcho.session(name);
  if (!shared) return honcho.session(name, { scopes });
  const page = await honcho.sessions({ filters: { id: name }, includeScopes: true, size: 1 });
  const existing = page.items.find((s) => s.id === name);
  if (!existing) return honcho.session(name, { scopes });
  const missing = scopes.filter((s) => !(existing.scopes ?? []).includes(s));
  return missing.length ? honcho.session(name, { scopes: missing }) : honcho.session(name);
}

/**
 * Swap the bearer on an existing client. Peers and sessions keep a reference to
 * the client's HTTP object, so they pick it up too; building a new client
 * instead would leave them sending the old token.
 */
export function setClientApiKey(honcho: Honcho, token: string): void {
  (honcho.http as unknown as { apiKey: string }).apiKey = token;
}
