import { beforeAll, expect, test } from "vitest";
import { Processor } from "../src/process/processor.ts";
import { Scrubber } from "../src/privacy/scrub.ts";
import { readEvent } from "../src/protocol/event.ts";
import { Symbolicator } from "../src/sourcemaps/symbolicate.ts";
import { StoredBuildFiles } from "../src/store/builds.ts";
import { Db } from "../src/store/db.ts";
import { listIssues } from "../src/store/issues.ts";
import { createProject } from "../src/store/projects.ts";
import { SearchError, tokenize } from "../src/store/search.ts";

const HOUR = 3_600_000;
const NOW = Date.UTC(2026, 11, 1, 12, 30);
let db: Db;

beforeAll(() => {
  db = new Db(":memory:").migrate();
  createProject(db, "Shop");
  db.run("INSERT INTO user (id, email, name, created_at) VALUES (1, 'ann@example.com', 'Ann', 0), (2, 'bob@example.com', 'Bob', 0)");
  const events = [
    { fn: "pay", value: "card 50% declined", release: "shop@1.2.0", url: "https://shop.example/checkout/pay", user: "ann@example.com", at: NOW - HOUR, times: 5 },
    { fn: "render", value: "no price", release: "shop@1.20.0", url: "https://shop.example/basket", user: "bob@example.com", at: NOW - 30 * HOUR, times: 1 },
    { fn: "sync", value: "timeout", release: "shop@1.2.7", url: "", user: "", at: NOW - 2 * HOUR, times: 2, tags: { queue: "mail_out" } },
  ];
  for (const { fn, value, release, url, user, at, times, tags } of events) {
    for (let i = 0; i < times; i++) {
      const raw = { release, tags, request: url ? { url } : undefined, user: user ? { email: user } : undefined, exception: [{ type: "Error", value, stacktrace: { frames: [{ function: fn, filename: "a.js", in_app: true }] } }] };
      db.run("INSERT INTO inbox (project_id, received_at, body) VALUES (1, ?, ?)", at, JSON.stringify(readEvent(raw, { receivedAt: at }, new Scrubber())));
    }
  }
  new Processor(db, new Symbolicator(new StoredBuildFiles(db))).run();
  db.run("UPDATE issue SET status = 'resolved' WHERE id = 2");
  db.run("UPDATE issue SET assignee = 1 WHERE id = 1");
});

const find = (search: string): number[] => listIssues(db, 1, { search, user: 1, range: "7d", sort: "recent", page: 0, now: NOW }).issues.map((issue) => issue.id).sort();

test.each<[string, number[]]>([
  ["", [1, 2, 3]],
  ["is:unresolved", [1, 3]],
  ["!is:open", [2]],
  ["-is:open", [2]],
  ["release:1.2", [1, 3]],
  ["release:1.2.0", [1]],
  ["release:shop@1.20.0", [2]],
  ["release:1.2*", [1, 2, 3]],
  ["first-release:1.20", [2]],
  ["url:checkout", [1]],
  ["is:unresolved release:1.2 url:checkout", [1]],
  ["!url:checkout", [2, 3]],
  ["declined", [1]],
  ["50%", [1]],
  ["%", [1]],
  ['"card 50% declined"', [1]],
  ["render", [2]],
  ["has:queue", [3]],
  ["queue:mail_out", [3]],
  ["queue:mailxout", []],
  ["queue:mail*", [3]],
  ["user:ann@example.com", [1]],
  ["user:*@example.com", [1, 2]],
  ["assigned:me", [1]],
  ["!assigned:me", [2, 3]],
  ["assigned:none", [2, 3]],
  ["assigned:ann", [1]],
  ["events:>1", [1, 3]],
  ["events:5", [1]],
  ["users:0", [3]],
  ["seen:<24h", [1, 3]],
  ["age:>1d", [2]],
  ["'; DROP TABLE issue; --", []],
])("%s", (search, expected) => expect(find(search)).toEqual(expected));

test.each(["is:odd", "events:many", "seen:yesterday", "release:"])("%s is explained", (search) => expect(() => find(search)).toThrow(SearchError));

test("reads quotes and stray signs", () => {
  expect(tokenize('browser:"Safari 18" ! "a \\"b\\"" -')).toEqual([
    { key: "browser", value: "Safari 18", not: false },
    { value: "!", not: false },
    { value: 'a "b"', not: false },
    { value: "-", not: false },
  ]);
});

test("the trace counts events by time", () => {
  const { issues, axis } = listIssues(db, 1, { search: "pay", user: 1, range: "24h", sort: "recent", page: 0, now: NOW });
  expect(issues[0]!.trace).toHaveLength(24);
  expect(issues[0]!.trace.slice(-2)).toEqual([5, 0]);
  for (const range of ["24h", "7d", "30d"] as const) {
    for (const issue of listIssues(db, 1, { search: "", user: 1, range, sort: "recent", page: 0, now: NOW + HOUR }).issues) {
      const expected = range === "24h" && issue.lastSeen < NOW - 24 * HOUR ? 0 : issue.events;
      expect(issue.trace.reduce((sum, value) => sum + value, 0), `issue ${issue.id} in ${range}`).toBe(expected);
    }
  }
  expect(axis.releases.map((release) => release.version)).toEqual(["shop@1.2.7", "shop@1.2.0"]);
});
