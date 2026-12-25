import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync, type SQLInputValue, type StatementSync } from "node:sqlite";
import { migrations } from "./schema.ts";

type Value = SQLInputValue | boolean | undefined;

/** One connection to the file. Statements are prepared once and kept. */
export class Db {
  readonly #db: DatabaseSync;
  readonly #statements = new Map<string, StatementSync>();
  #open = false;

  constructor(file: string, options: { sync: "full" | "normal" } = { sync: "full" }) {
    if (file !== ":memory:" && !existsSync(file)) {
      mkdirSync(dirname(file), { recursive: true });
      // The file holds what users did when something broke. Only the account of the server may read it.
      writeFileSync(file, "", { mode: 0o600 });
      chmodSync(file, 0o600);
    }
    this.#db = new DatabaseSync(file, { enableForeignKeyConstraints: true, timeout: 10_000 });
    // Must come before the first table, and lets the file shrink after old events are deleted.
    this.#db.exec("PRAGMA auto_vacuum = INCREMENTAL");
    this.#db.exec("PRAGMA journal_mode = WAL");
    this.#db.exec(`PRAGMA synchronous = ${options.sync}`);
    // Deleted means overwritten, not only unlinked.
    this.#db.exec("PRAGMA secure_delete = ON");
    this.#db.exec("PRAGMA cache_size = -32000");
    this.#db.exec("PRAGMA temp_store = MEMORY");
  }

  /** Brings the tables up to date. Refuses a file from a newer version instead of damaging it. */
  migrate(): this {
    this.transaction(() => {
      const { user_version: version } = this.get<{ user_version: number }>("PRAGMA user_version")!;
      if (version > migrations.length) throw new Error("this database was written by a newer version of Faultline");
      for (const sql of migrations.slice(version)) this.#db.exec(sql);
      this.#db.exec(`PRAGMA user_version = ${migrations.length}`);
    });
    return this;
  }

  run(sql: string, ...values: Value[]): { changes: number; lastInsertRowid: number } {
    const result = this.#prepare(sql).run(...values.map(toSql));
    return { changes: Number(result.changes), lastInsertRowid: Number(result.lastInsertRowid) };
  }

  get<T>(sql: string, ...values: Value[]): T | undefined {
    return this.#prepare(sql).get(...values.map(toSql)) as T | undefined;
  }

  all<T>(sql: string, ...values: Value[]): T[] {
    return this.#prepare(sql).all(...values.map(toSql)) as T[];
  }

  each<T>(sql: string, ...values: Value[]): Iterable<T> {
    // Not from the cache, because a statement cannot be run again while someone still reads from it.
    return this.#db.prepare(sql).iterate(...values.map(toSql)) as Iterable<T>;
  }

  exec(sql: string): void {
    this.#db.exec(sql);
  }

  /** Runs everything or nothing. Takes the write lock at the start, so that it cannot fail half way for lack of it. */
  transaction<T>(work: () => T): T {
    if (this.#open) return work();
    this.#db.exec("BEGIN IMMEDIATE");
    this.#open = true;
    try {
      const result = work();
      this.#db.exec("COMMIT");
      return result;
    } catch (error) {
      if (this.#db.isTransaction) this.#db.exec("ROLLBACK");
      throw error;
    } finally {
      this.#open = false;
    }
  }

  close(): void {
    this.#statements.clear();
    this.#db.close();
  }

  #prepare(sql: string): StatementSync {
    let statement = this.#statements.get(sql);
    if (!statement) {
      statement = this.#db.prepare(sql);
      // Searches produce many different statements.
      if (this.#statements.size > 500) this.#statements.clear();
      this.#statements.set(sql, statement);
    }
    return statement;
  }
}

function toSql(value: Value): SQLInputValue {
  return value === undefined ? null : typeof value === "boolean" ? Number(value) : value;
}
