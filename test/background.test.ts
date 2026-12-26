import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { Background } from "../src/process/background.ts";
import { Db } from "../src/store/db.ts";
import { createProject } from "../src/store/projects.ts";
import { envelope, failure, testServer } from "./server.ts";

test("the processing thread is started again after it died, and goes on where it was", async () => {
  const folder = mkdtempSync(join(tmpdir(), "faultline-thread-"));
  const file = join(folder, "data.db");
  // A file without tables makes the thread fail right away.
  const db = new Db(file);
  const background = new Background(file);
  const trouble: string[] = [];
  background.on("trouble", (message) => trouble.push(message));
  background.start();
  await expect.poll(() => trouble.length, { timeout: 5000 }).toBeGreaterThan(0);
  expect(trouble[0]).toContain("no such table");
  await expect(background.call("merge", 1, [2], 1)).rejects.toThrow("not running");

  db.migrate();
  const { id } = createProject(db, "Shop");
  db.run("INSERT INTO inbox (project_id, received_at, body) VALUES (?, ?, 'null'), (?, ?, '{}')", id, Date.now(), id, Date.now());
  const filed = new Promise((resolve) => background.once("filed", resolve));
  await filed;
  await expect.poll(() => db.get<{ count: number }>("SELECT count(*) AS count FROM inbox")!.count, { timeout: 5000 }).toBe(0);
  expect(db.all("SELECT error FROM unprocessed")).toHaveLength(2);
  await background.stop();
  db.close();
  rmSync(folder, { recursive: true });
});

test("from the SDK's request to the webhook of the team", async () => {
  const received: string[] = [];
  const hook = createServer((request, response) => {
    request.on("data", (chunk: Buffer) => received.push((JSON.parse(chunk.toString()) as { text: string }).text)).on("end", () => response.end("ok"));
  });
  await new Promise<void>((resolve) => hook.listen(0, "127.0.0.1", resolve));
  const server = await testServer({ allowedHosts: new Set(["127.0.0.1"]) });
  const project = server.addProject("Shop");
  const admin = await server.addPerson("ann@example.com", { admin: true });
  const target = `http://127.0.0.1:${(hook.address() as AddressInfo).port}/`;
  const { id } = (await admin<{ id: number }>("POST", "/projects/shop/channels", { kind: "webhook", target })).body;
  expect((await admin("POST", `/projects/shop/channels/${id}/test`, {})).status).toBe(200);
  for (let i = 0; i < 3; i++) {
    await fetch(`${server.url}/api/${project.id}/envelope/?sentry_key=${project.key}`, { method: "POST", body: envelope(failure("pay", "no money", { release: "1.0" })) });
  }
  await expect.poll(() => received.length, { timeout: 5000 }).toBe(2);
  await new Promise((resolve) => setTimeout(resolve, 300));
  expect(received).toEqual([expect.stringContaining("Test alert"), "*New issue* in Shop: <http://127.0.0.1/shop/issues/1|Error: no money>\npay in shop.js\nFirst seen in 1.0."]);
  await server.stop();
  hook.close();
});
