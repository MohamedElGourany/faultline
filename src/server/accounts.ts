import { createHash, randomBytes } from "node:crypto";
import type { Db } from "../store/db.ts";
import { HttpError } from "./http.ts";
import { checkPassword, hashPassword, passwordProblem } from "./passwords.ts";

export interface User {
  id: number;
  email: string;
  name: string;
  isAdmin: boolean;
}

export interface Session {
  user: User;
  /** Has to come back in a header with every change. Another site can send our cookie, but cannot read this. */
  csrf: string;
}

const DAY = 86_400_000;
const SESSION = 30 * DAY;
const INVITE = 7 * DAY;

/** Only hashes of tokens are stored. Whoever gets a copy of the file cannot log in with it. */
export const hashToken = (token: string): Buffer => createHash("sha256").update(token).digest();
export const newToken = (): string => randomBytes(32).toString("base64url");

export class Accounts {
  readonly #db: Db;
  readonly #throttle = new Throttle();

  constructor(db: Db) {
    this.#db = db;
  }

  get empty(): boolean {
    return !this.#db.get("SELECT 1 FROM user LIMIT 1");
  }

  async login(email: string, password: string, address: string, now = Date.now()): Promise<{ token: string; user: User }> {
    const keys = [`account ${email.trim().toLowerCase()}`, `address ${address}`];
    const wait = this.#throttle.wait(keys, now);
    if (wait > 0) throw new HttpError(429, `Too many attempts. Try again in ${wait < 90 ? `${wait} seconds` : `${Math.ceil(wait / 60)} minutes`}.`);
    // Counted before the check, so that many attempts at once do not all get in.
    this.#throttle.fail(keys, now);
    const row = this.#db.get<{ id: number; password: string | null }>("SELECT id, password FROM user WHERE email = ?", email.trim());
    if (!(await checkPassword(password, row?.password))) throw new HttpError(401, "The email address or the password is wrong.");
    this.#throttle.succeed(keys);
    return { token: this.#open(row!.id, now), user: this.#user(row!.id)! };
  }

  logout(token: string): void {
    this.#db.run("DELETE FROM session WHERE token = ?", hashToken(token));
  }

  session(token: string | undefined, now = Date.now()): Session | undefined {
    if (!token) return undefined;
    const row = this.#db.get<{ user_id: number; csrf: string; expires_at: number }>("SELECT user_id, csrf, expires_at FROM session WHERE token = ? AND expires_at > ?", hashToken(token), now);
    const user = row && this.#user(row.user_id);
    if (!user) return undefined;
    // Those who come back stay logged in. Once a day is enough to note that down.
    if (row.expires_at < now + SESSION - DAY) this.#db.run("UPDATE session SET expires_at = ? WHERE token = ?", now + SESSION, hashToken(token));
    return { user, csrf: row.csrf };
  }

  /** Creates the account without a password and returns the token of a link with which its owner sets one. */
  invite(email: string, name: string, isAdmin: boolean, now = Date.now()): { user: User; token: string } {
    const address = email.trim();
    if (!/^[^\s@<>,;"]+@[^\s@<>,;"]+$/.test(address) || address.length > 200) throw new HttpError(400, "That is not an email address.");
    if (this.#db.get("SELECT 1 FROM user WHERE email = ?", address)) throw new HttpError(409, "There is already an account with this email address.");
    const { lastInsertRowid: id } = this.#db.run("INSERT INTO user (email, name, is_admin, created_at) VALUES (?, ?, ?, ?)", address, name.trim().slice(0, 100) || address, isAdmin, now);
    return { user: this.#user(id)!, token: this.newLink(id, now) };
  }

  /** A link to set a new password. An earlier link for the same person ends. */
  newLink(user: number, now = Date.now()): string {
    const token = newToken();
    this.#db.transaction(() => {
      this.#db.run("DELETE FROM invite WHERE user_id = ?", user);
      this.#db.run("INSERT INTO invite (token, user_id, expires_at) VALUES (?, ?, ?)", hashToken(token), user, now + INVITE);
    });
    return token;
  }

  invited(token: string, now = Date.now()): User | undefined {
    const row = this.#db.get<{ user_id: number }>("SELECT user_id FROM invite WHERE token = ? AND expires_at > ?", hashToken(token), now);
    return row && this.#user(row.user_id);
  }

  async acceptInvite(token: string, password: string, now = Date.now()): Promise<{ token: string; user: User }> {
    const problem = passwordProblem(password);
    if (problem) throw new HttpError(400, problem);
    if (!this.invited(token, now)) throw new HttpError(404, "This link was used already or is too old. Ask for a new one.");
    const hash = await hashPassword(password);
    return this.#db.transaction(() => {
      // Looked up again, because hashing took a while and the link works only once.
      const user = this.invited(token, now);
      if (!user) throw new HttpError(404, "This link was used already or is too old. Ask for a new one.");
      this.#db.run("DELETE FROM invite WHERE user_id = ?", user.id);
      this.#db.run("UPDATE user SET password = ? WHERE id = ?", hash, user.id);
      // Whoever knew the old password is out.
      this.#db.run("DELETE FROM session WHERE user_id = ?", user.id);
      return { token: this.#open(user.id, now), user };
    });
  }

  #open(user: number, now: number): string {
    const token = newToken();
    this.#db.run("INSERT INTO session (token, user_id, csrf, created_at, expires_at) VALUES (?, ?, ?, ?, ?)", hashToken(token), user, newToken(), now, now + SESSION);
    return token;
  }

  #user(id: number): User | undefined {
    const row = this.#db.get<{ id: number; email: string; name: string; is_admin: number }>("SELECT id, email, name, is_admin FROM user WHERE id = ?", id);
    return row && { id: row.id, email: row.email, name: row.name, isAdmin: row.is_admin === 1 };
  }
}

/**
 * Slows down guessing: five attempts are free, and then each further one doubles the wait, up to 15 minutes. It counts
 * for the account, against many addresses that try one account, and for the address, against one that tries many
 * accounts, with four times as many free attempts because people share addresses.
 */
export class Throttle {
  readonly #failures = new Map<string, { count: number; until: number; at: number }>();

  wait(keys: string[], now: number): number {
    return Math.max(0, ...keys.map((key) => Math.ceil(((this.#failures.get(key)?.until ?? 0) - now) / 1000)));
  }

  fail(keys: string[], now: number): void {
    // Forgotten after an hour. This also keeps the map from growing.
    if (this.#failures.size > 10_000) for (const [key, entry] of this.#failures) if (entry.at < now - 3_600_000) this.#failures.delete(key);
    for (const key of keys) {
      const before = this.#failures.get(key);
      const count = (before && before.at > now - 3_600_000 ? before.count : 0) + 1;
      const free = key.startsWith("address ") ? 20 : 5;
      this.#failures.set(key, { count, at: now, until: count < free ? 0 : now + Math.min(1000 * 2 ** (count - free), 900_000) });
    }
  }

  succeed(keys: string[]): void {
    // The address keeps its count, or an attacker could reset it by logging in to an account of their own.
    for (const key of keys) if (key.startsWith("account ")) this.#failures.delete(key);
  }
}
