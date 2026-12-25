import { describe, expect, test } from "vitest";
import { Scrubber } from "../src/privacy/scrub.ts";
import { readEvent } from "../src/protocol/event.ts";

const now = Date.parse("2026-12-01T12:00:00Z");
const read = (raw: Record<string, unknown>, origin = {}) => readEvent(raw, { receivedAt: now, ...origin }, new Scrubber());

describe("time", () => {
  test("reads seconds and text", () => {
    expect(read({ timestamp: now / 1000 - 5 }).time).toBe(now - 5000);
    expect(read({ timestamp: "2026-12-01T11:59:00Z" }).time).toBe(now - 60_000);
    expect(read({ timestamp: "2026-12-01T11:59:00.5" }).time).toBe(now - 59_500);
    expect(read({}).time).toBe(now);
    expect(read({ timestamp: "yesterday" }).time).toBe(now);
  });

  test("corrects a clock that is wrong", () => {
    const hour = 3_600_000;
    const ahead = { timestamp: (now + hour - 10_000) / 1000 };
    expect(read(ahead, { sentAt: new Date(now + hour).toISOString() }).time).toBe(now - 10_000);
    expect(read(ahead).time).toBe(now);
  });

  test("an event that was sent late keeps its time", () => {
    const yesterday = now - 86_400_000;
    expect(read({ timestamp: yesterday / 1000 }, { sentAt: new Date(now - 200).toISOString() }).time).toBe(yesterday);
  });
});

test("the id in the envelope wins", () => {
  const [a, b] = ["a".repeat(32), "b".repeat(32)];
  expect(read({ event_id: a }).id).toBe(a);
  expect(read({ event_id: a }, { id: b }).id).toBe(b);
  expect(read({ event_id: "no" }).id).toMatch(/^[0-9a-f]{32}$/);
});

test("fills in log messages", () => {
  expect(read({ logentry: { message: "user %s has %d items", params: ["ann", 3] } }).message).toEqual({
    text: "user ann has 3 items",
    template: "user %s has %d items",
  });
  expect(read({ message: "plain" }).message).toEqual({ text: "plain" });
});

test("a long stack keeps its ends", () => {
  const frames = Array.from({ length: 1000 }, (_, line) => ({ function: "f", filename: "a.js", lineno: line }));
  const event = read({ exception: [{ type: "RangeError", stacktrace: { frames } }] });
  expect(event.exceptions[0]?.frames).toHaveLength(100);
  expect(event.exceptions[0]?.frames.at(-1)?.line).toBe(999);
  expect(event.shortened).toBe(true);
});

test("knows libraries when the SDK does not say", () => {
  const files = ["/app/shop.py", "/usr/lib/python3.12/json/decoder.py", "/venv/lib/site-packages/flask/app.py", "node:internal/process", "/srv/node_modules/x/i.js"];
  const event = read({ exception: { values: [{ stacktrace: { frames: files.map((filename) => ({ filename })) } }] } });
  expect(event.exceptions[0]?.frames.map((frame) => frame.inApp)).toEqual([true, false, false, false, false]);
});

test("nonsense never fails", () => {
  const junk: unknown[] = [null, 0, "x", [], {}, [[]], [null], { values: 1 }, { values: [null, 1, {}] }, [{ frames: 3 }], { __proto__: null }, true, 1e400];
  const fields = ["exception", "breadcrumbs", "tags", "user", "request", "contexts", "extra", "sdk", "message", "logentry", "fingerprint", "debug_meta", "timestamp", "level", "release", "platform"];
  for (const value of junk) {
    const event = read(Object.fromEntries(fields.map((field) => [field, value])));
    expect(JSON.parse(JSON.stringify(event))).toBeTruthy();
    read({ exception: { values: [{ type: value, value, stacktrace: { frames: [Object.fromEntries(["filename", "function", "lineno", "vars", "context_line", "pre_context"].map((field) => [field, value]))] } }] } });
    read({ request: Object.fromEntries(["url", "headers", "query_string", "data", "method"].map((field) => [field, value])) });
  }
});

test("data without end is cut", () => {
  let deep: unknown = "end";
  for (let i = 0; i < 5000; i++) deep = { a: deep };
  const wide = Object.fromEntries(Array.from({ length: 100 }, (_, i) => [`k${i}`, Array(100).fill("x".repeat(5000))]));
  const event = read({ extra: { deep, wide }, message: "m".repeat(100_000) });
  expect(event.shortened).toBe(true);
  expect(event.message?.text.length).toBe(8192);
  expect(JSON.stringify(event.extra.deep).length).toBeLessThan(100);
});
