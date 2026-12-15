import { describe, expect, test } from "bun:test";
import { chunkContent } from "../src/cache";

const partPrefix = /^\[Part \d+\/\d+\] /;
const strip = (chunks: string[]) => chunks.map((c) => c.replace(partPrefix, ""));
const decode = (s: string) => new TextDecoder().decode(new TextEncoder().encode(s));

describe("chunkContent", () => {
  test("never splits a surrogate pair on a hard split", () => {
    const text = "a" + "😀".repeat(30000);
    const chunks = strip(chunkContent(text, 24000));
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      expect(chunk.isWellFormed()).toBe(true);
      expect(decode(chunk)).toBe(chunk);
    }
    expect(chunks.join("")).toBe(text);
  });

  test.each([4, 6])("keeps small windows well-formed (maxSize %i)", (maxSize) => {
    const text = "a😀😀😀";
    const chunks = strip(chunkContent(text, maxSize));
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) expect(chunk.isWellFormed()).toBe(true);
    expect(chunks.join("")).toBe(text);
  });

  test("backs off to before a pair that straddles maxSize", () => {
    expect(strip(chunkContent("aaa😀bbb", 4))).toEqual(["aaa", "😀bb", "b"]);
  });

  test("terminates when maxSize is 1 and the text starts with a pair", () => {
    const chunks = strip(chunkContent("😀a", 1));
    expect(chunks).toEqual(["😀", "a"]);
  });

  test("still splits at newlines and spaces", () => {
    expect(strip(chunkContent("aaaa\nbbbb cccc", 9))).toEqual(["aaaa", "bbbb cccc"]);
    expect(strip(chunkContent("aaaa bbbb cccc", 9))).toEqual(["aaaa bbbb", "cccc"]);
  });

  test("returns short content untouched", () => {
    expect(chunkContent("hello", 10)).toEqual(["hello"]);
  });
});
