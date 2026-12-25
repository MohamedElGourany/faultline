import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { Processor } from "../src/process/processor.ts";
import { Scrubber } from "../src/privacy/scrub.ts";
import { readEvent } from "../src/protocol/event.ts";
import { Symbolicator } from "../src/sourcemaps/symbolicate.ts";
import { StoredBuildFiles } from "../src/store/builds.ts";
import { Db } from "../src/store/db.ts";
import { mergeIssues } from "../src/store/groups.ts";
import { createProject } from "../src/store/projects.ts";
import { deleteOldData } from "../src/store/retention.ts";

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 11, 1);

let folder: string;
let db: Db;
beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "faultline-retention-"));
  db = new Db(join(folder, "data.db")).migrate();
});
afterEach(() => {
  db.close();
  rmSync(folder, { recursive: true });
});

function file(project: number, at: number, fn: string, user: string, value = "failed"): void {
  const event = readEvent(
    { user: { username: user }, tags: { customer: user }, release: "1.0", exception: [{ type: "Error", value, stacktrace: { frames: [{ function: fn, filename: "a.js", in_app: true }] } }] },
    { receivedAt: at }, new Scrubber(),
  );
  db.run("INSERT INTO inbox (project_id, received_at, body) VALUES (?, ?, ?)", project, at, JSON.stringify(event));
  new Processor(db, new Symbolicator(new StoredBuildFiles(db))).run();
}

const bytes = (): Buffer => Buffer.concat(["data.db", "data.db-wal"].map((name) => join(folder, name)).filter(existsSync).map((name) => readFileSync(name)));

test("what is too old leaves no trace in the file", () => {
  const { id } = createProject(db, "Shop", { retentionDays: 30 });
  file(id, NOW - 40 * DAY, "gone", "Marguerite-Vandenberghe", "for Marguerite-Vandenberghe");
  file(id, NOW - 40 * DAY, "stays", "Marguerite-Vandenberghe");
  file(id, NOW - 10 * DAY, "stays", "Kasimir-Oyelaran");
  expect(bytes().includes("Marguerite-Vandenberghe")).toBe(true);

  expect(deleteOldData(db, NOW)).toEqual({ events: 2, issues: 1 });
  expect(bytes().includes("Marguerite")).toBe(false);
  expect(bytes().includes("Kasimir-Oyelaran")).toBe(true);
  expect(db.all("SELECT place, users, events FROM issue")).toMatchObject([{ place: "stays in a.js", users: 1, events: 2 }]);
  expect(db.get("SELECT count(*) AS n FROM event")).toMatchObject({ n: 1 });
  expect(db.get("PRAGMA integrity_check")).toMatchObject({ integrity_check: "ok" });
});

test("each project has its own time, and the file gets smaller", () => {
  const short = createProject(db, "Short", { retentionDays: 1 }).id;
  const long = createProject(db, "Long", { retentionDays: 365 }).id;
  for (let i = 0; i < 1200; i++) {
    const event = { ...readEvent({ extra: { noise: Array.from({ length: 40 }, () => Math.random()) }, exception: [{ type: "Error", value: "x" }] }, { receivedAt: NOW - 5 * DAY }, new Scrubber()) };
    db.run("INSERT INTO inbox (project_id, received_at, body) VALUES (?, ?, ?)", short, NOW - 5 * DAY, JSON.stringify(event));
  }
  const processor = new Processor(db, new Symbolicator(new StoredBuildFiles(db)));
  for (let i = 0; i < 6; i++) processor.run();
  file(long, NOW - 5 * DAY, "kept", "ann");
  db.all("PRAGMA wal_checkpoint(TRUNCATE)");
  const before = statSync(join(folder, "data.db")).size;
  expect(deleteOldData(db, NOW)).toEqual({ events: 1200, issues: 1 });
  expect(statSync(join(folder, "data.db")).size).toBeLessThan(before / 2);
  expect(db.all("SELECT place FROM issue")).toMatchObject([{ place: "kept in a.js" }]);
});

test("a merge outlives the events of the group that was merged", () => {
  const { id } = createProject(db, "Shop", { retentionDays: 30 });
  file(id, NOW - 40 * DAY, "quiet", "ann");
  file(id, NOW - 5 * DAY, "busy", "ann");
  mergeIssues(db, 2, [1], undefined, NOW);
  deleteOldData(db, NOW);
  file(id, NOW, "quiet", "ann");
  expect(db.all("SELECT id FROM issue")).toMatchObject([{ id: 2 }]);
});

test("only the owner of the process may read the file", () => {
  expect(statSync(join(folder, "data.db")).mode & 0o077).toBe(0);
});
