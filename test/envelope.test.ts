import { gzipSync, brotliCompressSync, deflateSync, zstdCompressSync } from "node:zlib";
import { describe, expect, test } from "vitest";
import { readKey } from "../src/protocol/auth.ts";
import { decodeBody } from "../src/protocol/encoding.ts";
import { parseEnvelope, ProtocolError } from "../src/protocol/envelope.ts";

const parse = (text: string) => {
  const { headers, items } = parseEnvelope(Buffer.from(text));
  return { headers, items: items.map((item) => [item.type, item.payload.toString()]) };
};

// The examples of the public specification.
describe("envelopes", () => {
  const dsn = '{"event_id":"9ec79c33ec9942ab8353589fcb2e04dc","dsn":"https://e12d836b15bb49d7bbf99e64295d995b:@sentry.io/42"}\n';
  const attachment = '{"type":"attachment","length":10,"content_type":"text/plain","filename":"hello.txt"}\n\ufeffHello\r\n\n';
  const event = '{"type":"event","length":41,"content_type":"application/json","filename":"application.log"}\n{"message":"hello world","level":"error"}';

  test.each([["with", "\n"], ["without", ""]])("reads items %s a newline at the end", (_, end) => {
    expect(parse(dsn + attachment + event + end).items).toEqual([
      ["attachment", "\ufeffHello\r\n"],
      ["event", '{"message":"hello world","level":"error"}'],
    ]);
  });

  test.each([["with", "\n"], ["without", ""]])("reads empty attachments %s a newline at the end", (_, end) => {
    const text = `{"event_id":"9ec79c33ec9942ab8353589fcb2e04dc"}\n{"type":"attachment","length":0}\n\n{"type":"attachment","length":0}\n${end}`;
    expect(parse(text).items).toEqual([["attachment", ""], ["attachment", ""]]);
  });

  test("an item without a length ends with its line", () => {
    expect(parse('{}\n{"type":"attachment"}\nhelloworld\n{"type":"session"}\n{"a":1}').items).toEqual([
      ["attachment", "helloworld"],
      ["session", '{"a":1}'],
    ]);
  });

  test("an envelope may be empty", () => {
    expect(parse('{"sent_at":"2026-01-01T00:00:00Z"}').items).toEqual([]);
  });

  test("bytes that are not text survive", () => {
    const payload = Buffer.from([0, 255, 10, 200]);
    const { items } = parseEnvelope(Buffer.concat([Buffer.from('{}\n{"type":"attachment","length":4}\n'), payload, Buffer.from("\n")]));
    expect(items[0]?.payload.equals(payload)).toBe(true);
  });

  test.each([
    ["nothing", ""],
    ["text that is not JSON", "hello\n"],
    ["a list as headers", "[]\n"],
    ["an item without a type", '{}\n{"length":1}\na'],
    ["an item that is longer than the envelope", '{}\n{"type":"event","length":10}\nabc'],
    ["an item that is longer than its length", '{}\n{"type":"event","length":2}\nabc\n'],
    ["a negative length", '{}\n{"type":"event","length":-1}\nabc\n'],
    ["a length that is text", '{}\n{"type":"event","length":"3"}\nabc\n'],
  ])("refuses %s", (_, text) => {
    expect(() => parse(text)).toThrow(ProtocolError);
  });
});

describe("content encoding", () => {
  const body = Buffer.from("{}\n".repeat(1000));

  test.each([
    ["gzip", gzipSync(body)],
    ["deflate", deflateSync(body)],
    ["br", brotliCompressSync(body)],
    ["zstd", zstdCompressSync(body)],
    [undefined, body],
  ])("decodes %s", async (name, encoded) => {
    expect((await decodeBody(encoded, name, 10_000)).equals(body)).toBe(true);
  });

  test("a small body cannot unpack into a huge one", async () => {
    const bomb = gzipSync(Buffer.alloc(50_000_000));
    expect(bomb.length).toBeLessThan(60_000);
    await expect(decodeBody(bomb, "gzip", 1_000_000)).rejects.toMatchObject({ status: 413 });
  });

  test("refuses damaged and unknown encodings", async () => {
    await expect(decodeBody(Buffer.from("no"), "gzip", 100)).rejects.toMatchObject({ status: 400 });
    await expect(decodeBody(body, "lzma", 100)).rejects.toMatchObject({ status: 415 });
  });
});

describe("keys", () => {
  const none = new URLSearchParams();
  const header = { "x-sentry-auth": "Sentry sentry_version=7, sentry_client=sentry.python/3.1.0, sentry_key=abc" };

  test("are found in the header, the query and the envelope", () => {
    expect(readKey(header, none, "1")).toBe("abc");
    expect(readKey({ authorization: "Sentry sentry_key=abc" }, none, "1")).toBe("abc");
    expect(readKey({}, new URLSearchParams("sentry_version=7&sentry_key=abc"), "1")).toBe("abc");
    expect(readKey({}, none, "1", "https://abc@errors.example.com/1")).toBe("abc");
    expect(readKey({}, none, "1", "https://abc:old-secret@errors.example.com/prefix/1")).toBe("abc");
  });

  test("must agree when there are several", () => {
    expect(readKey(header, new URLSearchParams("sentry_key=abc"), "1", "https://abc@x.example/1")).toBe("abc");
    expect(() => readKey(header, new URLSearchParams("sentry_key=other"), "1")).toThrow("different keys");
    expect(() => readKey(header, none, "1", "https://abc@x.example/2")).toThrow("another project");
  });

  test("are required", () => {
    expect(() => readKey({}, none, "1")).toThrow(expect.objectContaining({ status: 403 }));
    expect(() => readKey({ authorization: "Bearer abc" }, none, "1")).toThrow("missing");
  });
});
