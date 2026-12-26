import { groupEvent, type Grouping } from "../grouping/fingerprint.ts";
import { queueAlert } from "../alerts/outbox.ts";
import type { Event } from "../protocol/event.ts";
import type { Symbolicator } from "../sourcemaps/symbolicate.ts";
import { packEvent } from "../store/body.ts";
import type { Db } from "../store/db.ts";
import { Counts, finerHash, note } from "../store/groups.ts";
import { countDropped } from "../store/projects.ts";
import { findRelease, isAfter, type Release } from "../store/releases.ts";
import { describe } from "./describe.ts";
import { explainSpike, findSpike, HOUR } from "./spikes.ts";

interface Row {
  id: number;
  project_id: number;
  received_at: number;
  attempts: number;
  body: string;
}

interface Prepared {
  row: Row;
  event: Event;
  grouping: Grouping;
  hash: Buffer;
  finer: Record<"message" | "callers" | "transaction", Buffer>;
  body: Buffer;
}

interface IssueState {
  id: number;
  status: "open" | "resolved" | "ignored";
  resolved_at: number | null;
  resolved_after: number | null;
  regressions: number;
  spike_at: number | null;
}

const MAX_ATTEMPTS = 3;
const MAX_RELEASES = 5000;

/** Takes events from the inbox and files them. There is one of these for a database, in a thread of its own. */
export class Processor {
  readonly #db: Db;
  readonly #symbolicator: Symbolicator;

  constructor(db: Db, symbolicator: Symbolicator) {
    this.#db = db;
    this.#symbolicator = symbolicator;
  }

  /**
   * Files the next events and returns the projects they were for.
   *
   * What takes long happens first and without a lock. Then one transaction stores the events, changes the counts,
   * notes down alerts and empties the inbox. If the process dies at any point, either all of that happened or
   * none of it, and in that case the events are still in the inbox.
   */
  run(limit = 200): Set<number> {
    const rows = this.#db.all<Row>("SELECT id, project_id, received_at, attempts, body FROM inbox ORDER BY id LIMIT ?", limit);
    const prepared: Prepared[] = [];
    const failed: { row: Row; error: string }[] = [];
    for (const row of rows) {
      try {
        prepared.push(this.#prepare(row));
      } catch (error) {
        failed.push({ row, error: error instanceof Error ? `${error.name}: ${error.message}` : String(error) });
      }
    }
    if (rows.length > 0) this.#db.transaction(() => this.#store(prepared, failed));
    return new Set(rows.map((row) => row.project_id));
  }

  /**
   * The same for one event, after a crash of this thread. The attempt is written down before it begins, so that an
   * event that brings the thread down every time is put aside instead of blocking all others.
   */
  runCarefully(): Set<number> {
    const row = this.#db.get<Row>("SELECT id, project_id, received_at, attempts, body FROM inbox ORDER BY id LIMIT 1");
    if (!row) return new Set();
    if (row.attempts >= MAX_ATTEMPTS) {
      this.#db.transaction(() => this.#store([], [{ row, error: `processing stopped the thread ${row.attempts} times` }]));
      return new Set([row.project_id]);
    }
    this.#db.run("UPDATE inbox SET attempts = attempts + 1 WHERE id = ?", row.id);
    return this.run(1);
  }

  #prepare(row: Row): Prepared {
    const event = JSON.parse(row.body) as Event;
    this.#symbolicator.resolve(row.project_id, event);
    const grouping = groupEvent(event);
    const short = (hash: string): Buffer => Buffer.from(hash.slice(0, 16), "hex");
    return {
      row,
      event,
      grouping,
      hash: Buffer.from(grouping.hash, "hex"),
      finer: { message: short(grouping.finer.message), callers: short(grouping.finer.callers), transaction: short(grouping.finer.transaction) },
      body: packEvent(event),
    };
  }

  #store(prepared: Prepared[], failed: { row: Row; error: string }[]): void {
    const db = this.#db;
    const counts = new Counts();
    const states = new Map<number, IssueState>();
    const latest = new Map<number, Prepared & { release?: Release }>();

    for (const item of prepared) {
      const { row, event } = item;
      const uid = Buffer.from(event.id, "hex");
      if (db.get("SELECT 1 FROM event WHERE project_id = ? AND uid = ?", row.project_id, uid)) {
        // An SDK that got no answer sends the event again.
        countDropped(db, row.project_id, "sent twice", "error", 1, row.received_at);
        continue;
      }
      const release = event.release ? this.#release(row.project_id, event.release, row.received_at) : undefined;
      const group = this.#findGroup(item) ?? this.#createIssue(item, release);
      db.run(
        `INSERT INTO event (project_id, uid, grouping_id, time, received_at, release_id, by_message, by_callers, by_transaction, body)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        row.project_id, uid, group.id, event.time, row.received_at, release?.id, item.finer.message, item.finer.callers, item.finer.transaction, item.body,
      );
      counts.add(group.id, event, row.received_at);
      latest.set(group.issue, { ...item, ...(release && { release }) });

      let state = states.get(group.issue);
      if (!state) {
        state = db.get<IssueState>("SELECT id, status, resolved_at, resolved_after, regressions, spike_at FROM issue WHERE id = ?", group.issue)!;
        states.set(group.issue, state);
      }
      if (state.status === "resolved" && isRegression(db, state, event, release)) this.#reopen(state, item, release);
    }

    counts.write(db);
    for (const [issue, { row, event, release }] of latest) {
      const { title, detail, place } = describe(event);
      db.run(
        "UPDATE issue SET title = ?, detail = ?, place = ?, level = ?, platform = ?, last_release = coalesce(?, last_release) WHERE id = ?",
        title, detail, place, event.level, event.platform, release?.id, issue,
      );
      if (Math.floor(event.time / HOUR) === Math.floor(row.received_at / HOUR)) this.#checkSpike(states.get(issue)!, row, event);
    }
    for (const { row, error } of failed) {
      db.run("INSERT INTO unprocessed (project_id, received_at, error, body) VALUES (?, ?, ?, ?)", row.project_id, row.received_at, error.slice(0, 500), row.body);
    }
    for (const { row } of [...prepared, ...failed]) db.run("DELETE FROM inbox WHERE id = ?", row.id);
  }

  #release(project: number, version: string, now: number): Release | undefined {
    const known = this.#db.get<Release>("SELECT id, version, first_seen FROM release WHERE project_id = ? AND version = ?", project, version);
    if (known) return known;
    // Anyone who knows the DSN can make up releases. Real projects do not get this far.
    if (this.#db.get<{ count: number }>("SELECT count(*) AS count FROM release WHERE project_id = ?", project)!.count >= MAX_RELEASES) return undefined;
    const { lastInsertRowid: id } = this.#db.run("INSERT INTO release (project_id, version, first_seen) VALUES (?, ?, ?)", project, version, now);
    return { id, version, first_seen: now };
  }

  /** Follows the signs that splitting a group by hand leaves behind. */
  #findGroup(item: Prepared): { id: number; issue: number } | undefined {
    for (;;) {
      const group = this.#db.get<{ id: number; issue_id: number | null; split_by: "message" | "callers" | "transaction" | null }>(
        "SELECT id, issue_id, split_by FROM grouping WHERE project_id = ? AND hash = ?",
        item.row.project_id, item.hash,
      );
      if (!group) return undefined;
      if (!group.split_by) return { id: group.id, issue: group.issue_id! };
      item.hash = finerHash(item.hash, group.split_by, item.finer[group.split_by]);
    }
  }

  #createIssue(item: Prepared, release: Release | undefined): { id: number; issue: number } {
    const { row, event, grouping, hash } = item;
    const { title, detail, place } = describe(event);
    const { lastInsertRowid: issue } = this.#db.run(
      `INSERT INTO issue (project_id, title, detail, place, level, platform, first_seen, last_seen, first_release, last_release)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      row.project_id, title, detail, place, event.level, event.platform, row.received_at, row.received_at, release?.id, release?.id,
    );
    const { lastInsertRowid: id } = this.#db.run(
      "INSERT INTO grouping (project_id, hash, issue_id, method, parts, first_seen, last_seen) VALUES (?, ?, ?, ?, ?, ?, ?)",
      row.project_id, hash, issue, grouping.method, JSON.stringify(grouping.parts), row.received_at, row.received_at,
    );
    queueAlert(this.#db, row.project_id, issue, "new", "1", row.received_at, {
      title, detail, place,
      reason: release ? `First seen in ${release.version}.` : "Seen for the first time.",
    });
    return { id, issue };
  }

  #reopen(state: IssueState, { row, event }: Prepared, release: Release | undefined): void {
    state.status = "open";
    state.regressions++;
    this.#db.run(
      "UPDATE issue SET status = 'open', resolved_at = NULL, resolved_after = NULL, regressed_at = ?, regressions = ? WHERE id = ?",
      row.received_at, state.regressions, state.id,
    );
    note(this.#db, state.id, "regressed", release?.version ?? "", undefined, row.received_at);
    queueAlert(this.#db, row.project_id, state.id, "regression", String(state.regressions), row.received_at, {
      ...describe(event),
      reason: release ? `It was resolved and came back in ${release.version}.` : "It was resolved and came back.",
    });
  }

  #checkSpike(state: IssueState, row: Row, event: Event): void {
    if (state.status !== "open") return;
    // At most one alert in a day, because the hours after it are not news.
    if (state.spike_at !== null && row.received_at - state.spike_at < 24 * HOUR) return;
    const hour = Math.floor(row.received_at / HOUR);
    const rows = this.#db.all<{ hour: number; events: number }>(
      `SELECT hour, sum(grouping_hour.events) AS events FROM grouping JOIN grouping_hour ON grouping_id = grouping.id
       WHERE issue_id = ? AND hour >= ? GROUP BY hour`,
      state.id, hour - 24 * 7,
    );
    const { first_seen: first } = this.#db.get<{ first_seen: number }>("SELECT first_seen FROM issue WHERE id = ?", state.id)!;
    const spike = findSpike(new Map(rows.map((item) => [item.hour, item.events])), hour, Math.floor(first / HOUR));
    if (!spike) return;
    state.spike_at = row.received_at;
    const reason = explainSpike(spike);
    this.#db.run("UPDATE issue SET spike_at = ? WHERE id = ?", row.received_at, state.id);
    note(this.#db, state.id, "spike", reason, undefined, row.received_at);
    queueAlert(this.#db, row.project_id, state.id, "spike", String(hour), row.received_at, { ...describe(event), reason });
  }
}

/**
 * Whether an event shows that a resolved issue is back.
 *
 * If the issue was resolved for the next release, old releases may go on failing until everyone has the new one. Only a
 * release after the one that was the latest at that time is a surprise. An event that does not name its
 * release cannot be shown to be old, so it counts.
 */
export function isRegression(db: Db, issue: { resolved_at: number | null; resolved_after: number | null }, event: Event, release: Release | undefined): boolean {
  if (event.time <= (issue.resolved_at ?? 0)) return false;
  const after = issue.resolved_after === null ? undefined : findRelease(db, issue.resolved_after);
  return !after || !release || isAfter(release, after);
}
