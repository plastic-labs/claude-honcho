import { describe, expect, test } from "bun:test";
import { getEndpointInfo, normalizeHonchoBaseUrl } from "../src/config";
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
