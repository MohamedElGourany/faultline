import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { Agent, request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { Inbox } from "../src/server/inbox.ts";
import { Db } from "../src/store/db.ts";
import { createProject } from "../src/store/projects.ts";
import { envelope, failure } from "./server.ts";

const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const PORT = 9560;

let folder: string;
beforeEach(() => void (folder = mkdtempSync(join(tmpdir(), "faultline-kill-"))));
afterEach(() => rmSync(folder, { recursive: true }));

async function start(file: string): Promise<ChildProcess> {
  const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", cli, "start", "--port", String(PORT), "--data", file], { stdio: ["ignore", "pipe", "inherit"] });
  await new Promise<void>((resolve, reject) => {
    child.stdout.on("data", (chunk: Buffer) => chunk.includes("is running at") && resolve());
    child.once("exit", () => reject(new Error("the server did not start")));
  });
  return child;
}

const kill = (child: ChildProcess): Promise<void> =>
  new Promise((resolve) => {
    child.once("exit", () => resolve());
    child.kill("SIGKILL");
  });

/** Sends events as fast as it can until the server is gone, and returns the ids that were confirmed. */
async function load(key: string, project: number, confirmed: Set<string>, stop: { now: boolean }): Promise<void> {
  const agent = new Agent({ keepAlive: true });
  let failed = false;
  while (!stop.now && !failed) {
    const id = crypto.randomUUID().replaceAll("-", "");
    const body = envelope(failure(`step${Math.floor(Math.random() * 20)}`, "x".repeat(200)), { event_id: id });
    failed = !(await new Promise<boolean>((resolve) => {
      const outgoing = request(
        { host: "127.0.0.1", port: PORT, path: `/api/${project}/envelope/?sentry_key=${key}`, method: "POST", agent, headers: { "Content-Length": Buffer.byteLength(body) } },
        (response) => {
          response.resume();
          // The status line is the promise. What comes after it does not matter.
          if (response.statusCode === 200) confirmed.add(id);
          resolve(response.statusCode === 200);
        },
      );
      outgoing.on("error", () => resolve(false));
      outgoing.end(body);
    }));
  }
  agent.destroy();
}

test("no confirmed event is lost or stored twice when the process is killed under load", async () => {
  const file = join(folder, "data.db");
  const db = new Db(file).migrate();
  const { id: project, key } = createProject(db, "Shop", { eventsPerMinute: 1_000_000 });
  db.close();

  const confirmed = new Set<string>();
  for (let round = 0; round < 4; round++) {
    const child = await start(file);
    const stop = { now: false };
    const senders = Array.from({ length: 24 }, () => load(key, project, confirmed, stop));
    // At a random moment, in which some events are being received, some written and some filed.
    await new Promise((resolve) => setTimeout(resolve, 400 + Math.random() * 700));
    await kill(child);
    stop.now = true;
    await Promise.all(senders);
  }
  expect(confirmed.size).toBeGreaterThan(500);

  const after = new Db(file);
  const waiting = after.get<{ count: number }>("SELECT count(*) AS count FROM inbox")!.count;
  const child = await start(file);
  await expect.poll(() => after.get<{ count: number }>("SELECT count(*) AS count FROM inbox")!.count, { timeout: 20_000 }).toBe(0);
  const stored = after.all<{ uid: Uint8Array }>("SELECT uid FROM event").map((row) => Buffer.from(row.uid).toString("hex"));
  expect([...confirmed].filter((id) => !stored.includes(id))).toEqual([]);
  expect(new Set(stored).size).toBe(stored.length);
  // The counts are written together with the events, so they cannot disagree.
  expect(after.get("SELECT sum(events) AS events FROM issue")).toMatchObject({ events: stored.length });
  expect(after.get("SELECT sum(events) AS events FROM grouping_hour")).toMatchObject({ events: stored.length });
  expect(after.get("PRAGMA integrity_check")).toMatchObject({ integrity_check: "ok" });
  console.log(`killed four times: ${confirmed.size} events confirmed, ${stored.length} stored, ${waiting} were still waiting after the last kill`);
  after.close();
  await kill(child);
}, 90_000);

describe("the inbox", () => {
  test("confirms nothing if the disk refuses", async () => {
    const db = new Db(":memory:").migrate();
    const { id } = createProject(db, "Shop");
    let written = 0;
    const inbox = new Inbox(db, (events) => (written += events));
    db.exec("CREATE TRIGGER full BEFORE INSERT ON inbox WHEN new.body = 'bad' BEGIN SELECT raise(ABORT, 'disk full'); END");
    const results = await Promise.allSettled([inbox.add(id, 0, "good"), inbox.add(id, 0, "bad"), inbox.add(id, 0, "fine"), inbox.add(99, 0, "no such project")]);
    expect(results.map((result) => result.status)).toEqual(["fulfilled", "rejected", "fulfilled", "rejected"]);
    expect(db.all("SELECT body FROM inbox ORDER BY id")).toMatchObject([{ body: "good" }, { body: "fine" }]);
    expect(written).toBe(2);
  });
});
