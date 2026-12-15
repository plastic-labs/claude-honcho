import { Honcho } from "@honcho-ai/sdk";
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

/**
 * Swap the bearer on an existing client. Peers and sessions keep a reference to
 * the client's HTTP object, so they pick it up too; building a new client
 * instead would leave them sending the old token.
 */
export function setClientApiKey(honcho: Honcho, token: string): void {
  (honcho.http as unknown as { apiKey: string }).apiKey = token;
}
