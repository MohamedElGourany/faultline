import { createHash } from "node:crypto";
import type { SplitBy } from "../grouping/fingerprint.ts";
import { describe, tagsOf, userOf } from "../process/describe.ts";
import { HOUR } from "../process/spikes.ts";
import type { Event } from "../protocol/event.ts";
import { unpackEvent } from "./body.ts";
import type { Db } from "./db.ts";

/** The hash of the finer group that an event belongs to after its group was split. */
export function finerHash(hash: Uint8Array, by: SplitBy, value: Uint8Array): Buffer {
  return createHash("sha256").update(hash).update(by).update(value).digest().subarray(0, 16);
}

/** Values that an attacker or a careless program can make up without end are only counted up to here. */
const MAX_VALUES = 200;
const UNLIMITED = new Set(["release", "environment", "level"]);

/** Collects what events add to the counts, so that a hundred equal events cost one write. */
export class Counts {
  readonly #groups = new Map<number, { events: number; first: number; last: number; hours: Map<number, number>; tags: Map<string, number>; users: Map<string, number> }>();

  add(group: number, event: Event, receivedAt: number): void {
    let entry = this.#groups.get(group);
    if (!entry) {
      entry = { events: 0, first: receivedAt, last: receivedAt, hours: new Map(), tags: new Map(), users: new Map() };
      this.#groups.set(group, entry);
    }
    entry.events++;
    entry.first = Math.min(entry.first, receivedAt);
    entry.last = Math.max(entry.last, receivedAt);
    increase(entry.hours, Math.floor(event.time / HOUR));
    for (const [key, value] of Object.entries(tagsOf(event))) increase(entry.tags, `${key}\0${value}`);
    const user = userOf(event);
    if (user) increase(entry.users, user);
  }

  /** Writes the counts and returns the issues they belong to. With `into`, all go to that group. */
  write(db: Db, into?: number): Set<number> {
    const issues = new Set<number>();
    for (const [counted, entry] of this.#groups) {
      const group = into ?? counted;
      const { issue_id: issue } = db.get<{ issue_id: number }>(
        "UPDATE grouping SET events = events + ?, first_seen = min(first_seen, ?), last_seen = max(last_seen, ?) WHERE id = ? RETURNING issue_id",
        entry.events, entry.first, entry.last, group,
      )!;
      issues.add(issue);
      for (const [hour, events] of entry.hours) {
        db.run("INSERT INTO grouping_hour VALUES (?, ?, ?) ON CONFLICT DO UPDATE SET events = events + excluded.events", group, hour, events);
      }
      for (const [tag, events] of entry.tags) {
        const [key, value] = tag.split("\0") as [string, string];
        const { changes } = db.run(
          "UPDATE grouping_tag SET events = events + ?, last_seen = max(last_seen, ?) WHERE grouping_id = ? AND key = ? AND value = ?",
          events, entry.last, group, key, value,
        );
        if (changes > 0) continue;
        const known = UNLIMITED.has(key) ? 0 : db.get<{ count: number }>("SELECT count(*) AS count FROM grouping_tag WHERE grouping_id = ? AND key = ?", group, key)!.count;
        if (known < MAX_VALUES) db.run("INSERT INTO grouping_tag VALUES (?, ?, ?, ?, ?)", group, key, value, events, entry.last);
      }
      let newUsers = 0;
      for (const [who, events] of entry.users) {
        const { changes } = db.run(
          "UPDATE grouping_user SET events = events + ?, last_seen = max(last_seen, ?) WHERE grouping_id = ? AND who = ?",
          events, entry.last, group, who,
        );
        if (changes > 0) continue;
        // The issue may have met this person in another of its groups.
        if (!db.get("SELECT 1 FROM grouping JOIN grouping_user ON grouping_id = grouping.id WHERE issue_id = ? AND who = ?", issue, who)) newUsers++;
        db.run("INSERT INTO grouping_user VALUES (?, ?, ?, ?)", group, who, events, entry.last);
      }
      db.run(
        "UPDATE issue SET events = events + ?, users = users + ?, first_seen = min(first_seen, ?), last_seen = max(last_seen, ?) WHERE id = ?",
        entry.events, newUsers, entry.first, entry.last, issue,
      );
    }
    this.#groups.clear();
    return issues;
  }
}

function increase(map: Map<string, number> | Map<number, number>, key: string | number): void {
  const target = map as Map<string | number, number>;
  target.set(key, (target.get(key) ?? 0) + 1);
}

export function note(db: Db, issue: number, kind: string, detail: string, user: number | undefined, now: number): void {
  db.run("INSERT INTO activity (issue_id, user_id, time, kind, detail) VALUES (?, ?, ?, ?, ?)", issue, user, now, kind, detail);
}

/** Works out what an issue says about itself again after its groups have changed. */
function refresh(db: Db, issue: number): void {
  const last = db.get<{ body: Uint8Array; release_id: number | null }>(
    `SELECT body, release_id FROM event WHERE id =
       (SELECT max((SELECT max(id) FROM event WHERE grouping_id = grouping.id)) FROM grouping WHERE issue_id = ?)`,
    issue,
  );
  if (last) {
    const event = unpackEvent(last.body);
    const { title, detail, place } = describe(event);
    db.run(
      "UPDATE issue SET title = ?, detail = ?, place = ?, level = ?, platform = ?, last_release = ? WHERE id = ?",
      title, detail, place, event.level, event.platform, last.release_id, issue,
    );
  }
  db.run(
    `UPDATE issue SET
       events = (SELECT coalesce(sum(events), 0) FROM grouping WHERE issue_id = issue.id),
       users = (SELECT count(DISTINCT who) FROM grouping JOIN grouping_user ON grouping_id = grouping.id WHERE issue_id = issue.id),
       first_seen = (SELECT coalesce(min(first_seen), issue.first_seen) FROM grouping WHERE issue_id = issue.id),
       last_seen = (SELECT coalesce(max(last_seen), issue.last_seen) FROM grouping WHERE issue_id = issue.id)
     WHERE id = ?`,
    issue,
  );
}

/** Moves all groups of some issues into another one. New events of these groups follow. */
export function mergeIssues(db: Db, target: number, others: number[], user: number | undefined, now: number): void {
  db.transaction(() => {
    const into = db.get<{ project_id: number }>("SELECT project_id FROM issue WHERE id = ?", target);
    if (!into) return;
    for (const other of others) {
      if (other === target) continue;
      const from = db.get<{ title: string; detail: string }>("SELECT title, detail FROM issue WHERE id = ? AND project_id = ?", other, into.project_id);
      if (!from) continue;
      db.run("UPDATE grouping SET issue_id = ? WHERE issue_id = ?", target, other);
      db.run("DELETE FROM issue WHERE id = ?", other);
      note(db, target, "merged", [from.title, from.detail].filter(Boolean).join(": "), user, now);
    }
    refresh(db, target);
  });
}

/** Makes an issue of its own out of one group. */
export function separateGroup(db: Db, group: number, user: number | undefined, now: number): number | undefined {
  return db.transaction(() => {
    const row = db.get<{ issue_id: number; groups: number }>(
      "SELECT issue_id, (SELECT count(*) FROM grouping other WHERE other.issue_id = grouping.issue_id) AS groups FROM grouping WHERE id = ?",
      group,
    );
    if (!row?.issue_id || row.groups < 2) return undefined;
    const issue = issueFromGroup(db, group);
    if (issue === undefined) return undefined;
    refresh(db, row.issue_id);
    note(db, row.issue_id, "separated", String(issue), user, now);
    note(db, issue, "separated from", String(row.issue_id), user, now);
    return issue;
  });
}

function issueFromGroup(db: Db, group: number): number | undefined {
  const last = db.get<{ project_id: number; received_at: number }>("SELECT project_id, received_at FROM event WHERE grouping_id = ? ORDER BY id DESC LIMIT 1", group);
  if (!last) return undefined;
  const first = db.get<{ release_id: number | null }>("SELECT release_id FROM event WHERE grouping_id = ? AND release_id IS NOT NULL ORDER BY id LIMIT 1", group);
  const { lastInsertRowid: issue } = db.run(
    "INSERT INTO issue (project_id, title, detail, place, level, platform, first_seen, last_seen, first_release) VALUES (?, '', '', '', '', '', ?, ?, ?)",
    last.project_id, last.received_at, last.received_at, first?.release_id,
  );
  db.run("UPDATE grouping SET issue_id = ? WHERE id = ?", issue, group);
  refresh(db, issue);
  return issue;
}

/** Into how many groups a split would divide the stored events. */
export function previewSplit(db: Db, group: number): Record<SplitBy, number> {
  return db.get<Record<SplitBy, number>>(
    `SELECT count(DISTINCT by_message) AS message, count(DISTINCT by_callers) AS callers, count(DISTINCT by_transaction) AS "transaction"
     FROM event WHERE grouping_id = ?`,
    group,
  )!;
}

/**
 * Divides a group by something its hash leaves out. The largest part stays in the issue, and each other part gets
 * an issue of its own. The old hash stays behind as a sign that points new events to the finer groups.
 */
export function splitGroup(db: Db, group: number, by: SplitBy, user: number | undefined, now: number): number[] {
  const column = `by_${by}` as const;
  const old = db.get<{ project_id: number; hash: Uint8Array; issue_id: number; method: string; parts: string | null }>(
    "SELECT project_id, hash, issue_id, method, parts FROM grouping WHERE id = ? AND split_by IS NULL",
    group,
  );
  if (!old) return [];

  // Only this thread stores events, so nothing changes between reading them here and moving them below. Reading
  // takes the longest, and does not hold the write lock that new events need.
  const values = db.all<{ value: Uint8Array; events: number; first: number; last: number }>(
    `SELECT ${column} AS value, count(*) AS events, min(received_at) AS first, max(received_at) AS last FROM event WHERE grouping_id = ? GROUP BY 1 ORDER BY events DESC, max(id) DESC`,
    group,
  );
  const totals = new Map(values.map(({ value }) => [Buffer.from(value).toString("hex"), new Counts()]));
  for (const row of db.each<{ value: Uint8Array; received_at: number; body: Uint8Array }>(`SELECT ${column} AS value, received_at, body FROM event WHERE grouping_id = ?`, group)) {
    totals.get(Buffer.from(row.value).toString("hex"))!.add(group, unpackEvent(row.body), row.received_at);
  }

  return db.transaction(() => {
    const issues: number[] = [];
    values.forEach(({ value, first, last }, index) => {
      const { lastInsertRowid: finer } = db.run(
        "INSERT INTO grouping (project_id, hash, issue_id, method, parts, first_seen, last_seen) VALUES (?, ?, ?, ?, ?, ?, ?)",
        old.project_id, finerHash(old.hash, by, value), old.issue_id, old.method, old.parts, first, last,
      );
      db.run(`UPDATE event SET grouping_id = ? WHERE grouping_id = ? AND ${column} = ?`, finer, group, value);
      totals.get(Buffer.from(value).toString("hex"))!.write(db, finer);
      if (index === 0) return;
      const issue = issueFromGroup(db, finer);
      if (issue === undefined) return;
      note(db, issue, "split from", String(old.issue_id), user, now);
      issues.push(issue);
    });
    for (const table of ["grouping_hour", "grouping_tag", "grouping_user"]) db.run(`DELETE FROM ${table} WHERE grouping_id = ?`, group);
    db.run("UPDATE grouping SET split_by = ?, issue_id = NULL, events = 0 WHERE id = ?", by, group);
    refresh(db, old.issue_id);
    note(db, old.issue_id, "split", `${by}, ${values.length}`, user, now);
    return issues;
  });
}
