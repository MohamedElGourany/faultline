import type { Db } from "../store/db.ts";

export type AlertKind = "new" | "regression" | "spike";

/** What an alert says. How it looks is up to the way it is sent. */
export interface AlertMessage {
  kind: AlertKind | "held back" | "test";
  project: string;
  slug: string;
  issue?: number;
  title: string;
  detail: string;
  place: string;
  /** Why this alert was sent. */
  reason: string;
}

const COLUMNS: Record<AlertKind, string> = { new: "on_new", regression: "on_regression", spike: "on_spike" };
const HOUR = 3_600_000;
/** After a bad deployment there may be hundreds of new issues. Nobody reads that many messages. */
export const MAX_PER_HOUR = 30;

/**
 * Notes down an alert for each channel that wants it. Runs in the transaction that changes the issue, so that there is
 * an alert exactly if there was a reason for it. `reason` identifies that reason: writing it again does nothing.
 */
export function queueAlert(db: Db, project: number, issue: number, kind: AlertKind, key: string, now: number, message: Omit<AlertMessage, "kind" | "project" | "slug" | "issue">): void {
  const channels = db.all<{ id: number; name: string; slug: string }>(
    `SELECT channel.id, project.name, project.slug FROM channel JOIN project ON project.id = project_id
     WHERE project_id = ? AND ${COLUMNS[kind]} = 1`,
    project,
  );
  for (const { id, name, slug } of channels) {
    const { count } = db.get<{ count: number }>("SELECT count(*) AS count FROM delivery WHERE channel_id = ? AND created_at > ?", id, now - HOUR)!;
    const held = count >= MAX_PER_HOUR;
    const content: AlertMessage = held
      ? { kind: "held back", project: name, slug, title: "More alerts were held back", detail: "", place: "", reason: `There were ${MAX_PER_HOUR} alerts within an hour. The issue list has the rest.` }
      : { kind, project: name, slug, issue, ...message };
    db.run(
      "INSERT OR IGNORE INTO delivery (channel_id, issue_id, reason, message, next_at, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      id, held ? null : issue, held ? `held back:${Math.floor(now / HOUR)}` : `${kind}:${issue}:${key}`, JSON.stringify(content), now, now,
    );
  }
}
