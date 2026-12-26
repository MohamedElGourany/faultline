/** The thread that files events, so that a large source map never makes a request wait. */
import "../quiet.ts";
import { parentPort, workerData } from "node:worker_threads";
import type { SplitBy } from "../grouping/fingerprint.ts";
import { Symbolicator } from "../sourcemaps/symbolicate.ts";
import { packEvent, unpackEvent } from "../store/body.ts";
import { saveBuildFile, StoredBuildFiles, type Upload } from "../store/builds.ts";
import { Db } from "../store/db.ts";
import { mergeIssues, separateGroup, splitGroup } from "../store/groups.ts";
import { deleteIssue, deleteOldData, deleteProject, releaseSpace } from "../store/retention.ts";
import { Processor } from "./processor.ts";

const HOUR = 3_600_000;

const { file, careful } = workerData as { file: string; careful: boolean };
// Losing the last commits of this connection in a power cut is harmless: their events are then still in the inbox.
const db = new Db(file, { sync: "normal" });
const symbolicator = new Symbolicator(new StoredBuildFiles(db));
const processor = new Processor(db, symbolicator);
const port = parentPort!;

/**
 * Everything that changes groups or deletes events runs here as well. Since one thread does all of it, none of these
 * operations can meet another one half way.
 */
const operations = {
  merge: (target: number, others: number[], user: number) => mergeIssues(db, target, others, user, Date.now()),
  separate: (group: number, user: number) => separateGroup(db, group, user, Date.now()),
  split: (group: number, by: SplitBy, user: number) => splitGroup(db, group, by, user, Date.now()),
  deleteIssues: (issues: number[]) => {
    for (const issue of issues) deleteIssue(db, issue);
    releaseSpace(db);
  },
  deleteProject: (project: number) => {
    deleteProject(db, project);
    releaseSpace(db);
  },
  deleteOldData: () => deleteOldData(db),
  saveBuildFile: (project: number, upload: Upload) => saveBuildFile(db, project, upload),
  /** For events that came before their source map. They stay in their group, but become readable. */
  resolve: (id: number) => {
    const row = db.get<{ project_id: number; body: Uint8Array }>("SELECT project_id, body FROM event WHERE id = ?", id);
    if (!row) return false;
    const event = unpackEvent(row.body);
    if (!symbolicator.resolve(row.project_id, event)) return false;
    db.run("UPDATE event SET body = ? WHERE id = ?", packEvent(event), id);
    return true;
  },
};

export type Operations = typeof operations;
export type ToWorker = { type: "work" } | { type: "stop" } | { type: "call"; id: number; name: keyof Operations; values: unknown[] };
export type FromWorker =
  | { type: "filed"; projects: number[]; waiting: number }
  | { type: "answer"; id: number; value?: unknown; error?: { name: string; message: string } };

const send = (message: FromWorker): void => port.postMessage(message);
const waiting = (): number => db.get<{ count: number }>("SELECT count(*) AS count FROM inbox")!.count;

let stopped = false;
let running = false;
let carefulUntil = careful ? (db.get<{ id: number | null }>("SELECT max(id) AS id FROM inbox")!.id ?? 0) : 0;

function work(): void {
  if (stopped) return;
  running = true;
  const first = db.get<{ id: number }>("SELECT id FROM inbox ORDER BY id LIMIT 1");
  if (!first) {
    running = false;
    return;
  }
  if (first.id > carefulUntil) carefulUntil = 0;
  const projects = carefulUntil > 0 ? processor.runCarefully() : processor.run();
  send({ type: "filed", projects: [...projects], waiting: waiting() });
  // Between two batches, other messages get their turn.
  setImmediate(work);
}

port.on("message", (message: ToWorker) => {
  if (message.type === "stop") {
    stopped = true;
    clearInterval(cleaning);
    db.close();
    port.close();
    return;
  }
  if (message.type === "work") {
    if (!running) work();
    return;
  }
  try {
    const operation = operations[message.name] as (...values: unknown[]) => unknown;
    send({ type: "answer", id: message.id, value: operation(...message.values) });
  } catch (error) {
    const { name, message: text } = error instanceof Error ? error : new Error(String(error));
    send({ type: "answer", id: message.id, error: { name, message: text } });
  }
});

work();
deleteOldData(db);
const cleaning = setInterval(() => deleteOldData(db), HOUR);
