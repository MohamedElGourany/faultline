import type { Db } from "../store/db.ts";

interface Waiting {
  project: number;
  receivedAt: number;
  body: string;
  done(error?: Error): void;
}

/**
 * Writes accepted events to disk. The promise of `add` is kept only after the commit, and only then may the sender hear
 * that the event was accepted.
 *
 * Making sure that something is on the disk takes about as long for one event as for a hundred. So all events that arrived
 * since the last commit share the next one.
 */
export class Inbox {
  readonly #db: Db;
  readonly #written: (events: number) => void;
  #waiting: Waiting[] = [];

  constructor(db: Db, written: (events: number) => void) {
    this.#db = db;
    this.#written = written;
  }

  add(project: number, receivedAt: number, body: string): Promise<void> {
    return new Promise((resolve, reject) => {
      if (this.#waiting.length === 0) setImmediate(() => this.#write());
      this.#waiting.push({ project, receivedAt, body, done: (error) => (error ? reject(error) : resolve()) });
    });
  }

  #write(): void {
    const batch = this.#waiting;
    this.#waiting = [];
    this.#commit(batch);
  }

  #commit(batch: Waiting[]): void {
    try {
      this.#db.transaction(() => {
        for (const { project, receivedAt, body } of batch) {
          this.#db.run("INSERT INTO inbox (project_id, received_at, body) VALUES (?, ?, ?)", project, receivedAt, body);
        }
      });
    } catch (error) {
      // One event that cannot be stored, such as for a project that was just deleted, must not take others with it.
      if (batch.length > 1) for (const item of batch) this.#commit([item]);
      else batch[0]!.done(error as Error);
      return;
    }
    this.#written(batch.length);
    for (const { done } of batch) done();
  }
}
