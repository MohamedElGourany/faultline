import { beforeEach, describe, expect, test } from "vitest";
import { Processor } from "../src/process/processor.ts";
import { Scrubber } from "../src/privacy/scrub.ts";
import { readEvent } from "../src/protocol/event.ts";
import { Symbolicator } from "../src/sourcemaps/symbolicate.ts";
import { StoredBuildFiles } from "../src/store/builds.ts";
import { unpackEvent } from "../src/store/body.ts";
import { Db } from "../src/store/db.ts";
import { mergeIssues, previewSplit, separateGroup, splitGroup } from "../src/store/groups.ts";
import { createProject } from "../src/store/projects.ts";
import { latestRelease } from "../src/store/releases.ts";

const HOUR = 3_600_000;
const START = Date.UTC(2026, 11, 1, 10, 30);

let db: Db;
let processor: Processor;
let project: number;

beforeEach(() => {
  db = new Db(":memory:").migrate();
  processor = new Processor(db, new Symbolicator(new StoredBuildFiles(db)));
  project = createProject(db, "Shop").id;
});

interface Options {
  fn?: string;
  value?: string;
  at?: number;
  release?: string;
  user?: string;
  id?: string;
  caller?: string;
  tags?: Record<string, string>;
}

function send({ fn = "total", value = "no price", at = START, release, user, id, caller = "page", tags }: Options = {}): void {
  const raw = {
    event_id: id,
    timestamp: at / 1000,
    release,
    tags,
    user: user && { id: user },
    exception: [{ type: "TypeError", value, stacktrace: { frames: [caller, fn].map((name) => ({ function: name, filename: "shop.js", in_app: true })) } }],
  };
  const event = readEvent(raw, { receivedAt: at }, new Scrubber());
  db.run("INSERT INTO inbox (project_id, received_at, body) VALUES (?, ?, ?)", project, at, JSON.stringify(event));
}
const file = (options: Options = {}): void => {
  send(options);
  processor.run();
};

interface Issue {
  id: number; status: string; title: string; detail: string; place: string; events: number; users: number; regressions: number; first_release: number | null;
}
const issues = (): Issue[] => db.all<Issue>("SELECT * FROM issue ORDER BY id");
const groups = (issue: number): number[] => db.all<{ id: number }>("SELECT id FROM grouping WHERE issue_id = ? ORDER BY id", issue).map((row) => row.id);
const resolve = (issue: number, at: number, after?: number): void => {
  db.run("UPDATE issue SET status = 'resolved', resolved_at = ?, resolved_after = ? WHERE id = ?", at, after, issue);
};
const alerts = (): string[] => db.all<{ reason: string }>("SELECT reason FROM delivery ORDER BY id").map((row) => row.reason);
const addChannel = (): void => {
  db.run("INSERT INTO channel (project_id, kind, target, on_new, on_regression, on_spike, created_at) VALUES (?, 'webhook', 'https://x.example', 1, 1, 1, 0)", project);
};

describe("filing", () => {
  test("counts events, users, hours and tags", () => {
    send({ user: "ann", tags: { plan: "pro" } });
    send({ user: "ann", at: START + HOUR });
    send({ user: "bob", tags: { plan: "pro" } });
    send({ fn: "other" });
    processor.run();
    expect(issues()).toMatchObject([
      { title: "TypeError", detail: "no price", place: "total in shop.js", events: 3, users: 2 },
      { place: "other in shop.js", events: 1, users: 0 },
    ]);
    const [group] = groups(issues()[0]!.id);
    expect(db.all("SELECT events FROM grouping_hour WHERE grouping_id = ? ORDER BY hour", group!)).toMatchObject([{ events: 2 }, { events: 1 }]);
    expect(db.get("SELECT events FROM grouping_tag WHERE grouping_id = ? AND key = 'plan'", group!)).toMatchObject({ events: 2 });
    expect(db.get("SELECT count(*) AS n FROM inbox")).toMatchObject({ n: 0 });
  });

  test("an event that arrives twice counts once", () => {
    const id = "a".repeat(32);
    send({ id });
    send({ id });
    processor.run();
    file({ id });
    expect(issues()[0]?.events).toBe(1);
    expect(db.get("SELECT quantity FROM dropped")).toMatchObject({ quantity: 2 });
  });

  test("an event can be read again", () => {
    file({ user: "ann" });
    const { body } = db.get<{ body: Uint8Array }>("SELECT body FROM event")!;
    expect(unpackEvent(body)).toMatchObject({ user: { id: "ann" }, exceptions: [{ value: "no price" }] });
  });

  test("a broken row is put aside and does not hold up the others", () => {
    db.run("INSERT INTO inbox (project_id, received_at, body) VALUES (?, 0, '{\"exceptions\": 7}')", project);
    file();
    expect(issues()).toHaveLength(1);
    expect(db.all("SELECT error FROM unprocessed")).toHaveLength(1);
    expect(db.get("SELECT count(*) AS n FROM inbox")).toMatchObject({ n: 0 });
  });

  test("a row that stops the thread is given up after three attempts", () => {
    send();
    db.run("UPDATE inbox SET attempts = 3");
    send({ fn: "good" });
    processor.runCarefully();
    processor.runCarefully();
    expect(issues()).toMatchObject([{ place: "good in shop.js" }]);
    expect(db.get("SELECT error FROM unprocessed")).toMatchObject({ error: expect.stringContaining("3 times") as string });
  });

  test("a failure in the middle changes nothing", () => {
    send();
    send({ fn: "other" });
    db.exec("CREATE TRIGGER fail BEFORE DELETE ON inbox WHEN old.id = 2 BEGIN SELECT raise(ABORT, 'disk'); END");
    expect(() => processor.run()).toThrow("disk");
    expect(issues()).toHaveLength(0);
    expect(db.get("SELECT count(*) AS n FROM inbox")).toMatchObject({ n: 2 });
    db.exec("DROP TRIGGER fail");
    processor.run();
    expect(issues()).toHaveLength(2);
  });

  test("made-up values do not grow without end", () => {
    for (let i = 0; i < 300; i++) send({ tags: { request: `r${i}` } });
    processor.run(1000);
    expect(db.get("SELECT count(*) AS n FROM grouping_tag WHERE key = 'request'")).toMatchObject({ n: 200 });
  });
});

describe("resolved issues", () => {
  const release = (version: string): number => db.get<{ id: number }>("SELECT id FROM release WHERE version = ?", version)!.id;

  test("come back with a later release, and not with an old one", () => {
    file({ release: "shop@1.9.0" });
    file({ release: "shop@1.10.0", fn: "other" });
    const latest = latestRelease(db, project)!;
    expect(latest.version).toBe("shop@1.10.0");
    resolve(1, START, latest.id);
    file({ release: "shop@1.10.0", at: START + 1000 });
    file({ release: "shop@1.8.5", at: START + 2000 });
    expect(issues()[0]).toMatchObject({ status: "resolved", events: 3 });
    file({ release: "shop@1.10.1", at: START + 3000 });
    expect(issues()[0]).toMatchObject({ status: "open", events: 4, regressions: 1 });
    expect(db.get("SELECT kind, detail FROM activity")).toMatchObject({ kind: "regressed", detail: "shop@1.10.1" });
  });

  test("without version numbers, the order of appearance decides", () => {
    file({ release: "9f1c2ab" });
    resolve(1, START, release("9f1c2ab"));
    file({ release: "9f1c2ab", at: START + 1000 });
    expect(issues()[0]?.status).toBe("resolved");
    file({ release: "0a77e01", at: START + 2000 });
    expect(issues()[0]?.status).toBe("open");
  });

  test("that were resolved right now come back with any new event", () => {
    file({ release: "1.0.0" });
    resolve(1, START + 5000);
    // It happened before, and was only sent late.
    send({ release: "1.0.0", at: START + 4000 });
    processor.run();
    expect(issues()[0]?.status).toBe("resolved");
    file({ release: "1.0.0", at: START + 6000 });
    expect(issues()[0]?.status).toBe("open");
  });

  test("remember in which release they began", () => {
    file({ release: "1.0.0" });
    file({ release: "1.1.0", fn: "fresh" });
    file({ release: "1.1.0" });
    expect(issues().map((issue) => issue.first_release)).toEqual([release("1.0.0"), release("1.1.0")]);
  });
});

describe("alerts", () => {
  test("say once that an issue is new, and once for each time it came back", () => {
    addChannel();
    file();
    file({ at: START + 1000 });
    expect(alerts()).toEqual(["new:1:1"]);
    for (const at of [10_000, 20_000]) {
      resolve(1, START + at);
      file({ at: START + at + 1000 });
      file({ at: START + at + 2000 });
    }
    expect(alerts()).toEqual(["new:1:1", "regression:1:1", "regression:1:2"]);
  });

  test("are silent for issues that are ignored", () => {
    file();
    addChannel();
    db.run("UPDATE issue SET status = 'ignored'");
    for (let hour = 0; hour < 30; hour++) file({ at: START + hour * HOUR });
    for (let i = 0; i < 500; i++) send({ at: START + 30 * HOUR });
    processor.run(1000);
    expect(alerts()).toEqual([]);
  });

  test("announce a spike once, and explain it", () => {
    addChannel();
    for (let hour = 0; hour < 48; hour++) for (let i = 0; i < 4; i++) send({ at: START + hour * HOUR });
    processor.run(1000);
    expect(alerts()).toEqual(["new:1:1"]);
    for (let i = 0; i < 19; i++) send({ at: START + 48 * HOUR });
    processor.run();
    expect(alerts()).toHaveLength(1);
    file({ at: START + 48 * HOUR });
    file({ at: START + 48 * HOUR });
    for (let i = 0; i < 40; i++) send({ at: START + 49 * HOUR });
    processor.run();
    expect(alerts()).toHaveLength(2);
    const { message } = db.get<{ message: string }>("SELECT message FROM delivery ORDER BY id DESC")!;
    expect(JSON.parse(message)).toMatchObject({ kind: "spike", reason: "20 events in this hour. Usual is 4 an hour, and 20 counts as a spike." });
  });

  test("stop after thirty in an hour, and say so", () => {
    addChannel();
    for (let i = 0; i < 50; i++) send({ fn: `function${"abcdefghij"[i % 10]}${"klmnop"[Math.floor(i / 10)]}` });
    processor.run();
    expect(issues()).toHaveLength(50);
    expect(alerts()).toHaveLength(31);
    expect(alerts().at(-1)).toMatch(/^held back/);
  });
});

describe("changing groups by hand", () => {
  test("merging keeps all counts, and new events follow", () => {
    file({ user: "ann" });
    file({ fn: "other", user: "ann" });
    file({ fn: "other", user: "bob" });
    mergeIssues(db, 1, [2], undefined, START);
    expect(issues()).toMatchObject([{ id: 1, events: 3, users: 2 }]);
    file({ fn: "other", user: "bob" });
    file({ user: "cleo" });
    expect(issues()).toMatchObject([{ id: 1, events: 5, users: 3 }]);
  });

  test("a merged group can be taken out again", () => {
    file({ user: "ann" });
    file({ fn: "other", user: "ann", release: "1.0" });
    mergeIssues(db, 1, [2], undefined, START);
    const issue = separateGroup(db, groups(1)[1]!, undefined, START)!;
    expect(issues()).toMatchObject([{ id: 1, events: 1, users: 1 }, { id: issue, events: 1, users: 1, place: "other in shop.js" }]);
    file({ fn: "other" });
    expect(issues()[1]?.events).toBe(2);
    expect(separateGroup(db, groups(1)[0]!, undefined, START)).toBeUndefined();
  });

  test("issues of another project cannot be merged", () => {
    file();
    const other = createProject(db, "Other").id;
    project = other;
    file();
    mergeIssues(db, 1, [2], undefined, START);
    expect(issues()).toHaveLength(2);
  });

  test("a group can be split by what its hash leaves out, again and again", () => {
    for (let i = 0; i < 3; i++) send({ value: "no price", caller: "basket", user: "ann" });
    send({ value: "no price", caller: "invoice", user: "bob" });
    send({ value: "no currency", caller: "basket", user: "ann" });
    processor.run();
    const [group] = groups(1);
    expect(previewSplit(db, group!)).toEqual({ message: 2, callers: 2, transaction: 1 });

    const [second] = splitGroup(db, group!, "message", undefined, START);
    expect(issues()).toMatchObject([{ id: 1, detail: "no price", events: 4, users: 2 }, { id: second, detail: "no currency", events: 1, users: 1 }]);
    splitGroup(db, groups(1)[0]!, "callers", undefined, START);
    expect(issues().map((issue) => issue.events)).toEqual([3, 1, 1]);

    file({ value: "no price", caller: "invoice" });
    file({ value: "no currency", caller: "basket" });
    file({ value: "something else", caller: "basket" });
    expect(issues().map((issue) => issue.events)).toEqual([3, 2, 2, 1]);
    expect(splitGroup(db, group!, "message", undefined, START)).toEqual([]);
  });
});
