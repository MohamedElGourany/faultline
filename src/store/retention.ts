import type { Db } from "./db.ts";
import { listProjects } from "./projects.ts";

const DAY = 86_400_000;
const HOUR = 3_600_000;
/** Small enough that new events never wait long for the write lock. */
const STEP = 500;

/**
 * Deletes what is older than each project allows, in many small transactions.
 *
 * Not only events hold what users did. Tags, names of users and titles are copies from events, so they go as well:
 * `last_seen` says when a value was in an event for the last time, and if that is before the limit, no event that is
 * left contains it.
 */
export function deleteOldData(db: Db, now = Date.now()): { events: number; issues: number } {
  const total = { events: 0, issues: 0 };
  for (const project of listProjects(db)) {
    const limit = now - project.settings.retentionDays * DAY;
    total.events += deleteInSteps(db, "event", "project_id = ? AND received_at < ?", project.id, limit);
    for (const { id } of db.all<{ id: number }>("SELECT id FROM issue WHERE project_id = ? AND last_seen < ?", project.id, limit)) {
      deleteIssue(db, id);
      total.issues++;
    }
    const groups = "grouping_id IN (SELECT id FROM grouping WHERE project_id = ?)";
    db.run(`DELETE FROM grouping_tag WHERE ${groups} AND last_seen < ?`, project.id, limit);
    db.run(`DELETE FROM grouping_user WHERE ${groups} AND last_seen < ?`, project.id, limit);
    db.run(`DELETE FROM grouping_hour WHERE ${groups} AND hour < ?`, project.id, Math.floor(limit / HOUR));
    // A group of a merged issue may be silent while others go on. The hash keeps the merge, but says nothing.
    db.run("UPDATE grouping SET parts = NULL WHERE project_id = ? AND last_seen < ?", project.id, limit);
    db.run("UPDATE issue SET users = (SELECT count(DISTINCT who) FROM grouping JOIN grouping_user ON grouping_id = grouping.id WHERE issue_id = issue.id) WHERE project_id = ?", project.id);
    db.run("DELETE FROM delivery WHERE created_at < ? AND state != 'waiting' AND channel_id IN (SELECT id FROM channel WHERE project_id = ?)", limit, project.id);
    db.run("DELETE FROM activity WHERE time < ? AND issue_id IN (SELECT id FROM issue WHERE project_id = ?)", limit, project.id);
    db.run("DELETE FROM unprocessed WHERE project_id = ? AND received_at < ?", project.id, limit);
    db.run("DELETE FROM dropped WHERE project_id = ? AND day < ?", project.id, Math.floor(limit / DAY));
    db.run("DELETE FROM build_file WHERE project_id = ? AND created_at < ?", project.id, limit);
  }
  db.run("DELETE FROM session WHERE expires_at < ?", now);
  db.run("DELETE FROM invite WHERE expires_at < ?", now);
  releaseSpace(db);
  return total;
}

/** Deletes an issue with everything that belongs to it. */
export function deleteIssue(db: Db, issue: number): void {
  for (const { id } of db.all<{ id: number }>("SELECT id FROM grouping WHERE issue_id = ?", issue)) {
    deleteInSteps(db, "event", "grouping_id = ?", id);
  }
  db.run("DELETE FROM issue WHERE id = ?", issue);
}

export function deleteProject(db: Db, project: number): void {
  deleteInSteps(db, "inbox", "project_id = ?", project);
  deleteInSteps(db, "event", "project_id = ?", project);
  for (const { id } of db.all<{ id: number }>("SELECT id FROM issue WHERE project_id = ?", project)) deleteIssue(db, id);
  db.run("DELETE FROM project WHERE id = ?", project);
}

function deleteInSteps(db: Db, table: "event" | "inbox", where: string, ...values: number[]): number {
  let total = 0;
  for (;;) {
    const { changes } = db.run(`DELETE FROM ${table} WHERE id IN (SELECT id FROM ${table} WHERE ${where} LIMIT ${STEP})`, ...values);
    total += changes;
    if (changes < STEP) return total;
  }
}

/**
 * Gives free pages back to the file system and empties the log. SQLite overwrites what is deleted in the main file
 * (`secure_delete`), but the log still holds the pages from before.
 */
export function releaseSpace(db: Db): void {
  for (;;) {
    const { freelist_count: free } = db.get<{ freelist_count: number }>("PRAGMA freelist_count")!;
    if (free === 0) break;
    db.exec("PRAGMA incremental_vacuum(2000)");
    if (db.get<{ freelist_count: number }>("PRAGMA freelist_count")!.freelist_count >= free) break;
  }
  db.all("PRAGMA wal_checkpoint(TRUNCATE)");
}
