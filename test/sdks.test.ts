/** The official SDKs against a real server. Only the DSN is ours. */
import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { chromium } from "@playwright/test";
import * as esbuild from "esbuild";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import type { Event } from "../src/protocol/event.ts";
import { injectFolder, uploadFolder } from "../src/cli/sourcemaps.ts";
import type { EventDetails, IssueRow } from "../src/store/issues.ts";
import { PASSWORD, testServer, type Caller, type TestServer } from "./server.ts";

const run = promisify(execFile);
const here = (path: string): string => fileURLToPath(new URL(path, import.meta.url));

let server: TestServer;
let call: Caller;
beforeAll(async () => {
  server = await testServer();
  call = await server.addPerson("admin@example.com", { admin: true });
  expect(PASSWORD).toBeTruthy();
});
afterAll(() => server.stop());

async function issues(slug: string): Promise<IssueRow[]> {
  await server.settled();
  return (await call<{ issues: IssueRow[] }>("GET", `/projects/${slug}/issues`)).body.issues;
}
async function newest(issue: IssueRow): Promise<Event> {
  return (await call<EventDetails>("GET", `/issues/${issue.id}/events/latest`)).body.event;
}
const find = (list: IssueRow[], title: string): IssueRow => {
  const issue = list.find((item) => item.title === title);
  if (!issue) throw new Error(`no issue "${title}" among ${list.map((item) => item.title).join(", ")}`);
  return issue;
};

test("@sentry/node with Express", async () => {
  const project = server.addProject("Node");
  await run(process.execPath, [here("sdk/express-app.mjs")], { env: { ...process.env, SENTRY_DSN: project.dsn } });
  const list = await issues(project.slug);
  expect(list.map((issue) => issue.title).sort()).toEqual(["AggregateError", "PaymentError", "stock is low"]);

  const event = await newest(find(list, "PaymentError"));
  expect(event.exceptions.map((exception) => [exception.type, exception.value, exception.frames.findLast((frame) => frame.inApp)?.fn])).toEqual([
    ["Error", "provider refused 5", "charge"],
    ["PaymentError", "payment failed", "pay"],
  ]);
  expect(event).toMatchObject({ release: "shop@1.2.0", environment: "test", transaction: "GET /pay", user: { id: "7", email: "ann@example.com" }, tags: { plan: "pro" } });
  expect(event.exceptions.at(-1)?.frames.at(-1)?.code).toContain('throw new PaymentError("payment failed"');
  expect(event.breadcrumbs).toContainEqual(expect.objectContaining({ category: "basket", message: "added green tea", data: { sku: "tea-1", password: "[removed]" } }));
  expect(JSON.stringify(event)).not.toContain("hunter2horse");
  expect(find(list, "stock is low").level).toBe("warning");

  // The program traces requests as well. The SDK was told that nobody wants that.
  await expect.poll(() => server.db.get("SELECT 1 AS found FROM dropped WHERE project_id = ? AND category IN ('span', 'transaction')", project.id), { timeout: 8000 }).toBeTruthy();
});

test("sentry-sdk for Python with Flask", async () => {
  const python = process.env.FAULTLINE_TEST_PYTHON ?? here("../.venv/bin/python");
  if (!existsSync(python)) throw new Error("Run `npm run test:setup` first. It installs the Python SDK into .venv.");
  const project = server.addProject("Python");
  await run(python, [here("sdk/flask_app.py")], { env: { ...process.env, SENTRY_DSN: project.dsn } });
  const list = await issues(project.slug);
  expect(list.map((issue) => [issue.title, issue.events]).sort()).toEqual([["RuntimeError", 2], ["stock of Assam fell to 0", 2]]);

  const event = await newest(find(list, "RuntimeError"));
  expect(event.exceptions.map((exception) => [exception.type, exception.value, exception.frames.at(-1)?.fn])).toEqual([
    ["KeyError", "'tea-8'", "reserve"],
    ["RuntimeError", "could not reserve", "reserve_route"],
  ]);
  const frame = event.exceptions[0]!.frames.at(-1)!;
  expect(frame.code).toBe("    if len(password) > 0 and LEVELS[sku] < count:");
  expect(frame.vars).toMatchObject({ sku: "'tea-8'", password: expect.stringMatching(/^\[/) as string });
  expect(event.platform).toBe("python");
  expect(event.request?.method).toBe("GET");
  expect(JSON.stringify(event)).not.toContain("hunter2horse");
  expect(JSON.stringify(event)).not.toContain("203.0.113.9");
});

describe("@sentry/browser in Chromium, minified", () => {
  let folder: string;
  let shop: Server;
  beforeAll(async () => {
    folder = mkdtempSync(join(tmpdir(), "faultline-browser-"));
    mkdirSync(join(folder, "assets"));
    await esbuild.build({ entryPoints: [here("sdk/browser-app.ts")], bundle: true, minify: true, sourcemap: true, format: "esm", target: "es2022", outfile: join(folder, "assets/shop.js") });
    shop = createServer((request, response) => {
      const path = request.url!.split("?")[0]!;
      const file = join(folder, path);
      if (path === "/") response.setHeader("Content-Type", "text/html").end(readFileSync(join(folder, "index.html")));
      else if (path.endsWith(".js") && existsSync(file)) response.setHeader("Content-Type", "text/javascript").end(readFileSync(file));
      else response.writeHead(404).end();
    });
    await new Promise<void>((resolve) => shop.listen(0, "127.0.0.1", resolve));
  });
  afterAll(() => {
    shop.close();
    rmSync(folder, { recursive: true });
  });

  test("errors arrive across origins, and become readable with the source map", async () => {
    const project = server.addProject("Web");
    writeFileSync(join(folder, "index.html"), `<!doctype html><meta name="dsn" content="${project.dsn}"><button id="offer">Offer</button><button id="later">Later</button><script type="module" src="/assets/shop.js"></script>`);
    const { token } = (await call<{ token: string }>("POST", `/projects/${project.slug}/upload-tokens`, { name: "test" })).body;

    const visit = async (): Promise<void> => {
      const browser = await chromium.launch();
      try {
        const page = await browser.newPage();
        const sent: number[] = [];
        page.on("response", (response) => response.url().includes("/envelope/") && response.request().method() === "POST" && sent.push(response.status()));
        await page.goto(`http://127.0.0.1:${(shop.address() as AddressInfo).port}/?step=1`);
        await page.click("#offer");
        await page.click("#later");
        await expect.poll(() => sent.length, { timeout: 10_000 }).toBeGreaterThanOrEqual(2);
        await page.waitForTimeout(300);
        expect(new Set(sent)).toEqual(new Set([200]));
      } finally {
        await browser.close();
      }
    };

    // First without a source map, as if someone forgot the upload.
    await visit();
    const before = find(await issues(project.slug), "TypeError");
    const unreadable = await newest(before);
    expect(unreadable.exceptions[0]!.frames.at(-1)!.file).toMatch(/\/assets\/shop\.js$/);
    expect(unreadable.request?.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/$/);

    // The map arrives late and is found by release and path. The stored event becomes readable.
    await uploadFolder({ folder, url: server.url, token, release: "shop-web@2.0.0", prefix: "/" }, () => undefined);
    const crash = { fn: "", file: expect.stringMatching(/test\/sdk\/browser-app\.ts$|browser-app\.ts$/) as string, line: 21, code: "    return Math.min(...this.#items.map((item) => item.offer!.percent));" };
    expect((await newest(before)).exceptions[0]!.frames.at(-1)).toMatchObject(crash);

    // With a debug id, neither the release nor the path matters.
    server.db.run("DELETE FROM build_file");
    injectFolder(folder, () => undefined);
    const lines: string[] = [];
    await uploadFolder({ folder, url: server.url, token, prefix: "/somewhere/else" }, (line) => lines.push(line));
    expect(lines[0]).toContain("debug id");
    await visit();
    const list = await issues(project.slug);
    const readable = await newest(list.find((issue) => issue.title === "TypeError" && issue.id !== before.id)!);
    const frames = readable.exceptions[0]!.frames;
    expect(readable.scripts).toHaveLength(1);
    expect(frames.at(-1)).toMatchObject(crash);
    expect(frames.map((frame) => frame.fn)).toEqual(expect.arrayContaining(["showOffer", "Basket.cheapestOffer"]));
    expect(readable.user).toEqual({ username: "ann" });
    expect(find(list, "Error").detail).toBe("nobody waits for this");
  });
});
