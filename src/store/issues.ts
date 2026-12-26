import { groupEvent, type Part, type SplitBy } from "../grouping/fingerprint.ts";
import { REASONS } from "../grouping/frames.ts";
import { HOUR } from "../process/spikes.ts";
import type { Event, Level } from "../protocol/event.ts";
import { unpackEvent } from "./body.ts";
import type { Db } from "./db.ts";
import { previewSplit } from "./groups.ts";
import { latestRelease, listReleases } from "./releases.ts";
import { parseSearch } from "./search.ts";

export type Status = "open" | "resolved" | "ignored";

export interface IssueRow {
  id: number;
  status: Status;
  title: string;
  detail: string;
  place: string;
  level: Level;
  firstSeen: number;
  lastSeen: number;
  events: number;
  users: number;
  assignee: { id: number; name: string } | null;
  regressed: boolean;
  /** Events per slot of the time range of the list, the oldest first. */
  trace: number[];
}

export const RANGES = {
  "24h": { hours: 24, slot: 1 },
  "7d": { hours: 24 * 7, slot: 2 },
  "30d": { hours: 24 * 30, slot: 8 },
} as const;
export type Range = keyof typeof RANGES;

export interface Axis {
  /** Time of the beginning of the first slot and of the end of the last. */
  start: number;
  end: number;
  slot: number;
  /** Releases that were first seen in this time. */
  releases: { version: string; at: number }[];
}

const SORTS = {
  recent: "issue.last_seen DESC, issue.id DESC",
  new: "issue.first_seen DESC, issue.id DESC",
  events: "issue.events DESC, issue.id DESC",
  users: "issue.users DESC, issue.id DESC",
} as const;
export type Sort = keyof typeof SORTS;

const PAGE = 50;

export function axis(db: Db, project: number, range: Range, now: number): Axis {
  const { hours, slot } = RANGES[range];
  const end = (Math.floor(now / HOUR) + 1) * HOUR;
  const start = end - hours * HOUR;
  const releases = listReleases(db, project).filter((release) => release.first_seen >= start).slice(-30);
  return { start, end, slot: slot * HOUR, releases: releases.map((release) => ({ version: release.version, at: release.first_seen })) };
}

export function listIssues(
  db: Db,
  project: number,
  query: { search: string; user: number; range: Range; sort: Sort; page: number; now: number },
): { issues: IssueRow[]; total: number; axis: Axis; latestRelease: string | null } {
  const { sql, values } = parseSearch(query.search, { user: query.user, now: query.now });
  const { total } = db.get<{ total: number }>(`SELECT count(*) AS total FROM issue WHERE project_id = ? AND ${sql}`, project, ...values)!;
  const rows = db.all<Omit<IssueRow, "assignee" | "regressed" | "trace"> & { assignee: number | null; assigneeName: string | null; regressed: number }>(
    `SELECT issue.id, status, title, detail, place, level, first_seen AS firstSeen, last_seen AS lastSeen, events, users,
            assignee, user.name AS assigneeName, regressed_at IS NOT NULL AND status = 'open' AS regressed
     FROM issue LEFT JOIN user ON user.id = assignee
     WHERE project_id = ? AND ${sql} ORDER BY ${SORTS[query.sort]} LIMIT ${PAGE} OFFSET ?`,
    project, ...values, query.page * PAGE,
  );
  const time = axis(db, project, query.range, query.now);
  const traces = readTraces(db, rows.map((row) => row.id), time);
  return {
    total,
    axis: time,
    latestRelease: latestRelease(db, project)?.version ?? null,
    issues: rows.map(({ assigneeName, ...row }) => ({
      ...row,
      assignee: row.assignee === null ? null : { id: row.assignee, name: assigneeName ?? "" },
      regressed: row.regressed === 1,
      trace: traces.get(row.id)!,
    })),
  };
}

function readTraces(db: Db, issues: number[], time: Axis): Map<number, number[]> {
  const slots = (time.end - time.start) / time.slot;
  const traces = new Map(issues.map((id) => [id, Array<number>(slots).fill(0)]));
  if (issues.length === 0) return traces;
  const rows = db.all<{ issue: number; slot: number; events: number }>(
    // Numbers from JavaScript arrive as floating point, so the division has to be cut by hand.
    `SELECT issue_id AS issue, CAST((hour * ${HOUR} - ?) / ? AS INTEGER) AS slot, sum(grouping_hour.events) AS events
     FROM grouping JOIN grouping_hour ON grouping_id = grouping.id
     WHERE issue_id IN (${issues.map(() => "?").join(",")}) AND hour >= ? AND hour < ? GROUP BY 1, 2`,
    time.start, time.slot, ...issues, time.start / HOUR, time.end / HOUR,
  );
  for (const row of rows) traces.get(row.issue)![row.slot] = row.events;
  return traces;
}

export interface IssueDetails extends IssueRow {
  project: string;
  platform: string;
  firstRelease: string | null;
  lastRelease: string | null;
  resolvedAt: number | null;
  resolvedAfter: string | null;
  regressions: number;
  /** What "in the next release" would mean now. */
  latestRelease: string | null;
  axis: Axis;
  tags: { key: string; total: number; values: { value: string; events: number }[] }[];
  people: { who: string; events: number; lastSeen: number }[];
  groups: { id: number; hash: string; method: string; parts: Part[]; events: number; firstSeen: number; lastSeen: number; split: Record<SplitBy, number> }[];
  activity: { time: number; kind: string; detail: string; user: string | null }[];
  stored: number;
}

const TAG_ORDER = ["release", "environment", "url", "transaction", "browser", "os", "runtime", "server", "handled", "level", "logger"];

export function readIssue(db: Db, id: number, range: Range, now: number): IssueDetails | undefined {
  const row = db.get<Record<string, unknown> & { project_id: number }>(
    `SELECT issue.id, issue.project_id, project.slug AS project, status, title, detail, place, level, platform,
            issue.first_seen AS firstSeen, last_seen AS lastSeen, events, users, assignee, user.name AS assigneeName,
            regressed_at IS NOT NULL AND status = 'open' AS regressed, regressions, resolved_at AS resolvedAt,
            (SELECT version FROM release WHERE id = first_release) AS firstRelease,
            (SELECT version FROM release WHERE id = last_release) AS lastRelease,
            (SELECT version FROM release WHERE id = resolved_after) AS resolvedAfter
     FROM issue JOIN project ON project.id = issue.project_id LEFT JOIN user ON user.id = assignee WHERE issue.id = ?`,
    id,
  );
  if (!row) return undefined;
  const { project_id: project, assignee, assigneeName, regressed, ...rest } = row;
  const time = axis(db, project, range, now);
  const groups = db.all<{ id: number; hash: Uint8Array; method: string; parts: string | null; events: number; firstSeen: number; lastSeen: number }>(
    "SELECT id, hash, method, parts, events, first_seen AS firstSeen, last_seen AS lastSeen FROM grouping WHERE issue_id = ? ORDER BY events DESC LIMIT 100",
    id,
  );
  return {
    ...(rest as unknown as IssueRow & Pick<IssueDetails, "project" | "platform" | "firstRelease" | "lastRelease" | "resolvedAt" | "resolvedAfter" | "regressions">),
    assignee: assignee === null ? null : { id: assignee as number, name: assigneeName as string },
    regressed: regressed === 1,
    latestRelease: latestRelease(db, project)?.version ?? null,
    axis: time,
    trace: readTraces(db, [id], time).get(id)!,
    tags: readTags(db, id),
    people: db.all(
      `SELECT who, sum(person.events) AS events, max(person.last_seen) AS lastSeen FROM grouping JOIN grouping_user person ON grouping_id = grouping.id
       WHERE issue_id = ? GROUP BY who ORDER BY events DESC LIMIT 20`,
      id,
    ),
    groups: groups.map((group) => ({
      ...group,
      hash: Buffer.from(group.hash).toString("hex"),
      parts: group.parts ? (JSON.parse(group.parts) as Part[]) : [],
      split: previewSplit(db, group.id),
    })),
    activity: db.all(
      "SELECT time, kind, detail, user.name AS user FROM activity LEFT JOIN user ON user.id = user_id WHERE issue_id = ? ORDER BY activity.id DESC LIMIT 50",
      id,
    ),
    stored: db.get<{ count: number }>("SELECT count(*) AS count FROM event WHERE grouping_id IN (SELECT id FROM grouping WHERE issue_id = ?)", id)!.count,
  };
}

function readTags(db: Db, issue: number): IssueDetails["tags"] {
  const rows = db.all<{ key: string; value: string; events: number }>(
    `SELECT key, value, sum(tag.events) AS events FROM grouping JOIN grouping_tag tag ON grouping_id = grouping.id
     WHERE issue_id = ? GROUP BY key, value ORDER BY events DESC, value`,
    issue,
  );
  const tags = new Map<string, IssueDetails["tags"][number]>();
  for (const { key, value, events } of rows) {
    let tag = tags.get(key);
    if (!tag) tags.set(key, (tag = { key, total: 0, values: [] }));
    tag.total += events;
    if (tag.values.length < 8) tag.values.push({ value, events });
  }
  const rank = (key: string): number => (TAG_ORDER.includes(key) ? TAG_ORDER.indexOf(key) : TAG_ORDER.length);
  return [...tags.values()].sort((a, b) => rank(a.key) - rank(b.key) || a.key.localeCompare(b.key)).slice(0, 40);
}

export interface EventRow {
  id: number;
  uid: string;
  time: number;
  release: string | null;
  detail: string;
  user: string | null;
  url: string | null;
}

/** A page of the events of an issue, the newest first. */
export function listEvents(db: Db, issue: number, before: number): EventRow[] {
  return db.all<{ id: number; uid: Uint8Array; time: number; release: string | null; body: Uint8Array }>(
    `SELECT event.id, uid, time, release.version AS release, body FROM event LEFT JOIN release ON release.id = release_id
     WHERE grouping_id IN (SELECT id FROM grouping WHERE issue_id = ?) AND event.id < ? ORDER BY event.id DESC LIMIT 50`,
    issue, before,
  ).map(({ body, uid, ...row }) => {
    const event = unpackEvent(body);
    return {
      ...row,
      uid: Buffer.from(uid).toString("hex"),
      detail: (event.exceptions.at(-1)?.value || event.message?.text || "").slice(0, 200),
      user: event.user?.email ?? event.user?.username ?? event.user?.id ?? null,
      url: event.request?.url ?? event.transaction ?? null,
    };
  });
}

export interface EventDetails {
  id: number;
  event: Event;
  receivedAt: number;
  newer: number | null;
  older: number | null;
  /** How this event got into its group, worked out again from the event itself. */
  grouping: { hash: string; group: number; method: string; parts: Part[]; reasons: Record<string, string> };
}

export function readStoredEvent(db: Db, issue: number, which: number | "latest" | "oldest"): EventDetails | undefined {
  // One look into the index for each group of the issue, however many events there are.
  const nearest = (order: "max" | "min", condition: string, ...values: number[]): number | null =>
    db.get<{ id: number | null }>(
      `SELECT ${order}((SELECT ${order}(id) FROM event WHERE grouping_id = grouping.id ${condition})) AS id FROM grouping WHERE issue_id = ?`,
      ...values, issue,
    )!.id;
  const id = which === "latest" ? nearest("max", "") : which === "oldest" ? nearest("min", "") : which;
  if (id === null) return undefined;
  const row = db.get<{ body: Uint8Array; received_at: number; grouping_id: number; hash: Uint8Array }>(
    "SELECT body, received_at, grouping_id, hash FROM event JOIN grouping ON grouping.id = grouping_id WHERE event.id = ? AND issue_id = ?",
    id, issue,
  );
  if (!row) return undefined;
  const event = unpackEvent(row.body);
  const { method, parts } = groupEvent(event);
  return {
    id,
    event,
    receivedAt: row.received_at,
    newer: nearest("min", "AND event.id > ?", id),
    older: nearest("max", "AND event.id < ?", id),
    grouping: { hash: Buffer.from(row.hash).toString("hex"), group: row.grouping_id, method, parts, reasons: REASONS },
  };
}
