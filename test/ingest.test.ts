import { gzipSync } from "node:zlib";
import { request } from "node:http";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { envelope, failure, testServer, type TestServer } from "./server.ts";

let server: TestServer;
let project: ReturnType<TestServer["addProject"]>;
beforeAll(async () => {
  server = await testServer();
  project = server.addProject("Shop");
});
afterAll(() => server.stop());

const send = (body: string | Buffer, options: { path?: string; key?: string; headers?: Record<string, string>; method?: string } = {}): Promise<Response> =>
  fetch(`${server.url}${options.path ?? `/api/${project.id}/envelope/`}`, {
    method: options.method ?? "POST",
    headers: { "X-Sentry-Auth": `Sentry sentry_version=7, sentry_key=${options.key ?? project.key}`, ...options.headers },
    ...(options.method === "GET" ? {} : { body: body as string }),
  });
const dropped = (reason: string): number => {
  // The server writes these counts every few seconds. Asking the database directly would mean to wait for that.
  return server.db.get<{ quantity: number }>("SELECT sum(quantity) AS quantity FROM dropped WHERE reason = ?", reason)?.quantity ?? 0;
};

describe("accepting", () => {
  test("answers with the id, and files the event", async () => {
    const id = "1".repeat(32);
    const response = await send(gzipSync(envelope(failure("accept"), { event_id: id })), { headers: { "Content-Encoding": "gzip" } });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ id });
    await server.settled();
    expect(server.db.get("SELECT events FROM issue WHERE place = 'accept in shop.js'")).toMatchObject({ events: 1 });
  });

  test("takes the key from the query or the envelope", async () => {
    const query = await fetch(`${server.url}/api/${project.id}/envelope/?sentry_key=${project.key}&sentry_version=7`, { method: "POST", body: envelope(failure("q")) });
    expect(query.status).toBe(200);
    const inside = await fetch(`${server.url}/api/${project.id}/envelope/`, { method: "POST", body: envelope(failure("q"), { dsn: project.dsn }) });
    expect(inside.status).toBe(200);
  });

  test("takes single events from old SDKs", async () => {
    const response = await send(JSON.stringify(failure("old", "from the store endpoint")), { path: `/api/${project.id}/store/` });
    expect(response.status).toBe(200);
    expect(((await response.json()) as { id: string }).id).toMatch(/^[0-9a-f]{32}$/);
    await server.settled();
    expect(server.db.get("SELECT 1 AS found FROM issue WHERE place = 'old in shop.js'")).toBeTruthy();
  });

  test("lets browsers on other sites send, and read the limits", async () => {
    const preflight = await fetch(`${server.url}/api/${project.id}/envelope/`, { method: "OPTIONS", headers: { Origin: "https://shop.example", "Access-Control-Request-Method": "POST" } });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-allow-origin")).toBe("*");
    expect(preflight.headers.get("access-control-allow-headers")).toContain("X-Sentry-Auth");
    const response = await send(envelope(failure("cors")), { headers: { Origin: "https://shop.example" } });
    expect(response.headers.get("access-control-allow-origin")).toBe("*");
    expect(response.headers.get("access-control-expose-headers")).toContain("X-Sentry-Rate-Limits");
  });

  test("drops what it does not support, and tells the SDK to stop sending it", async () => {
    const items = ['{"type":"transaction"}\n{"spans":[]}', '{"type":"session"}\n{}', '{"type":"something_new"}\n{}'].join("\n");
    const response = await send(`{}\n${items}\n${envelope(failure("mixed")).split("\n").slice(1).join("\n")}`);
    expect(response.status).toBe(200);
    const [limit] = response.headers.get("x-sentry-rate-limits")!.split(",");
    const [seconds, categories] = limit!.split(":");
    expect(seconds).toBe("3600");
    expect(categories!.split(";")).toEqual(expect.arrayContaining(["transaction", "span", "session", "replay", "profile"]));
    // An empty list would mean everything, and errors are the point.
    expect(categories!.split(";")).not.toContain("error");
    expect(categories!.split(";")).not.toContain("");
    await server.settled();
    expect(server.db.get("SELECT 1 AS found FROM issue WHERE place = 'mixed in shop.js'")).toBeTruthy();
  });
});

describe("refusing", () => {
  test.each([
    ["an unknown key", () => send(envelope(failure("x")), { key: "0".repeat(32) }), 403],
    ["the key of another project", () => send(envelope(failure("x")), { key: server.addProject("Other").key }), 403],
    ["no key", () => fetch(`${server.url}/api/${project.id}/envelope/`, { method: "POST", body: envelope(failure("x")) }), 403],
    ["a damaged envelope", () => send("nope"), 400],
    ["an event that is not JSON", () => send('{}\n{"type":"event"}\nnope\n'), 400],
    ["a body that is not what its encoding says", () => send("nope", { headers: { "Content-Encoding": "gzip" } }), 400],
    ["an unknown encoding", () => send("nope", { headers: { "Content-Encoding": "lzma" } }), 415],
    ["an event over one megabyte", () => send(envelope({ message: "x".repeat(1_100_000) })), 413],
    ["a bomb", () => send(gzipSync(Buffer.alloc(80_000_000)), { headers: { "Content-Encoding": "gzip" } }), 413],
    ["another method", () => send("", { method: "GET" }), 405],
  ])("%s", async (_, act, status) => {
    const response = await act();
    expect(response.status).toBe(status);
    expect(response.headers.get("x-sentry-error")).toBeTruthy();
    expect(response.headers.get("access-control-allow-origin")).toBe("*");
  });

  test("a key that was turned off", async () => {
    const other = server.addProject("Off");
    server.db.run("UPDATE project_key SET active = 0 WHERE key = ?", other.key);
    expect((await send(envelope(failure("x")), { key: other.key, path: `/api/${other.id}/envelope/` })).status).toBe(403);
  });

  test("a body that announces too much is refused before it is read", async () => {
    const status = await new Promise((resolve, reject) => {
      const outgoing = request(`${server.url}/api/${project.id}/envelope/`, { method: "POST", headers: { "Content-Length": 900_000_000 } }, (response) => resolve(response.statusCode));
      outgoing.on("error", reject);
      outgoing.write("{}");
    });
    expect(status).toBe(413);
  });

  test("a client that disappears in the middle does no harm", async () => {
    await new Promise<void>((resolve) => {
      const outgoing = request(`${server.url}/api/${project.id}/envelope/`, { method: "POST", headers: { "Content-Length": 1000 } });
      outgoing.on("error", () => resolve());
      outgoing.write("{}");
      setTimeout(() => outgoing.destroy(), 50);
    });
    expect((await send(envelope(failure("after")))).status).toBe(200);
  });
});

test("too many events in a minute are answered with a pause for errors only", async () => {
  const small = server.addProject("Small", { eventsPerMinute: 3 });
  const responses: Response[] = [];
  for (let i = 0; i < 5; i++) responses.push(await send(envelope(failure("busy")), { key: small.key, path: `/api/${small.id}/envelope/` }));
  expect(responses.map((response) => response.status)).toEqual([200, 200, 200, 429, 429]);
  const last = responses.at(-1)!;
  expect(Number(last.headers.get("retry-after"))).toBeGreaterThan(0);
  expect(last.headers.get("x-sentry-rate-limits")).toMatch(/^\d+:error;default:project:events_per_minute, 3600:/);
  // Another project is not affected.
  expect((await send(envelope(failure("fine")))).status).toBe(200);
});

test("counts what SDKs say they did not send", async () => {
  const report = JSON.stringify({ discarded_events: [{ reason: "before_send", category: "error", quantity: 4 }, { reason: "<script>", category: "error", quantity: 1 }, { reason: "x", category: "y", quantity: -5 }] });
  expect((await send(`{}\n{"type":"client_report"}\n${report}\n`)).status).toBe(200);
  await expect.poll(() => dropped("SDK: before_send"), { timeout: 8000 }).toBe(4);
  expect(dropped("SDK: <script>")).toBe(0);
  expect(dropped("not supported")).toBe(3);
});

test("nothing secret reaches the file, not even while an event waits", async () => {
  const { readFileSync, readdirSync } = await import("node:fs");
  await send(envelope(failure("secret", "password: hunter2horse", { extra: { api_key: "hunter2horse" }, user: { ip_address: "{{auto}}" }, request: { url: "/", cookies: "a=hunter2horse" } })));
  await server.settled();
  const bytes = Buffer.concat(readdirSync(server.folder).map((name) => readFileSync(`${server.folder}/${name}`)));
  expect(bytes.includes("secret in shop.js")).toBe(true);
  expect(bytes.includes("hunter2horse")).toBe(false);
});
