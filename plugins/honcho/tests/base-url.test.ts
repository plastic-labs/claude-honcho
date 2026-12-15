import { describe, expect, test } from "bun:test";
import { getEndpointInfo, getHonchoClientOptions, normalizeHonchoBaseUrl } from "../src/config";
import { newHonchoClient } from "../src/honcho-client";
import { honchoSessionUrl } from "../src/styles";

const config = (baseUrl: string) =>
  ({ apiKey: "k", peerName: "p", workspace: "ws", aiPeer: "a", baseUrl: normalizeHonchoBaseUrl(baseUrl) }) as never;

describe("normalizeHonchoBaseUrl", () => {
  test.each([
    ["https://api.honcho.dev", "https://api.honcho.dev"],
    ["https://api.honcho.dev/", "https://api.honcho.dev"],
    ["https://api.honcho.dev/v3", "https://api.honcho.dev"],
    ["https://api.honcho.dev/v3/", "https://api.honcho.dev"],
    ["http://localhost:8000//", "http://localhost:8000"],
    ["https://host.example/honcho", "https://host.example/honcho"],
    ["https://host.example/honcho/", "https://host.example/honcho"],
    ["https://host.example/honcho/v3/", "https://host.example/honcho"],
  ])("%s -> %s", (input, expected) => {
    expect(normalizeHonchoBaseUrl(input)).toBe(expected);
  });
});

describe("a versioned Honcho cloud URL", () => {
  test.each(["https://api.honcho.dev", "https://api.honcho.dev/", "https://api.honcho.dev/v3/"])(
    "%s is production and links the session",
    (url) => {
      expect(getEndpointInfo(config(url))).toEqual({ type: "production", url: "https://api.honcho.dev" });
      expect(honchoSessionUrl(config(url), "s")).not.toBeNull();
    },
  );
});

describe("client URLs", () => {
  const urlFor = (baseUrl: string, path: string) => {
    const honcho = newHonchoClient(getHonchoClientOptions(config(baseUrl)));
    return (honcho.http as unknown as { buildURL(p: string): string }).buildURL(path);
  };

  test.each([
    ["https://api.honcho.dev", "https://api.honcho.dev/v3/workspaces"],
    ["https://api.honcho.dev/v3/", "https://api.honcho.dev/v3/workspaces"],
    ["http://127.0.0.1:9102/honcho", "http://127.0.0.1:9102/honcho/v3/workspaces"],
    ["http://127.0.0.1:9102/honcho/v3", "http://127.0.0.1:9102/honcho/v3/workspaces"],
  ])("%s sends /v3/workspaces to %s", (baseUrl, expected) => {
    expect(urlFor(baseUrl, "/v3/workspaces")).toBe(expected);
  });

  test("keeps the query string", () => {
    const honcho = newHonchoClient(getHonchoClientOptions(config("http://gw/honcho")));
    const http = honcho.http as unknown as { buildURL(p: string, q?: Record<string, unknown>): string };
    expect(http.buildURL("/v3/workspaces/ws/peers", { page: 2 })).toBe("http://gw/honcho/v3/workspaces/ws/peers?page=2");
  });
});
