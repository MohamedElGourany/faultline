import * as http from "node:http";
import * as https from "node:https";
import { isIP } from "node:net";
import { createTransport, type Transporter } from "nodemailer";
import type { Db } from "../store/db.ts";
import { hostOf, isPublicAddress, ForbiddenAddress, parseTarget, publicLookup } from "./address.ts";
import type { AlertMessage } from "./outbox.ts";

export interface SenderOptions {
  /** Where the web app is, for links. */
  publicUrl: string;
  smtpUrl?: string;
  mailFrom?: string;
  /** Internal hosts that webhooks may go to, by name or address. */
  allowedHosts: ReadonlySet<string>;
  timeout?: number;
}

/** Trying again would lead to the same answer. */
class Refused extends Error {}

const MINUTE = 60_000;
const PAUSES = [1, 5, 30, 120, 360].map((minutes) => minutes * MINUTE);

const HEADLINES: Record<AlertMessage["kind"], string> = {
  new: "New issue", regression: "Issue is back", spike: "Unusually many events", "held back": "Alerts held back", test: "Test alert",
};

/**
 * Sends the alerts that the processing thread noted down.
 *
 * An alert is marked as sent after the other side has confirmed it. If this process dies in between, the alert is
 * sent again: a message that comes twice is better than one that never comes.
 */
export class AlertSender {
  readonly #db: Db;
  readonly #options: SenderOptions;
  readonly #mail: Transporter | undefined;
  #running: Promise<void> | undefined;
  #stopped = false;

  constructor(db: Db, options: SenderOptions) {
    this.#db = db;
    this.#options = options;
    this.#mail = options.smtpUrl ? createTransport(options.smtpUrl, { connectionTimeout: 10_000, socketTimeout: 20_000 } as object) : undefined;
  }

  get canMail(): boolean {
    return this.#mail !== undefined;
  }

  /** Sends what is due. While one round is running, a further call waits for it instead of starting another. */
  run(now = Date.now()): Promise<void> {
    this.#running ??= this.#round(now).finally(() => (this.#running = undefined));
    return this.#running;
  }

  /** Ends after the messages that are on their way. The others stay in the database until the next start. */
  async stop(): Promise<void> {
    this.#stopped = true;
    await this.#running;
  }

  async #round(now: number): Promise<void> {
    while (!this.#stopped) {
      const due = this.#db.all<{ id: number; kind: "webhook" | "email"; target: string; message: string; attempts: number }>(
        `SELECT delivery.id, kind, target, message, attempts FROM delivery JOIN channel ON channel.id = channel_id
         WHERE state = 'waiting' AND next_at <= ? ORDER BY next_at LIMIT 8`,
        now,
      );
      if (due.length === 0) return;
      await Promise.all(
        due.map(async ({ id, kind, target, message, attempts }) => {
          try {
            await this.send(kind, target, JSON.parse(message) as AlertMessage);
            this.#db.run("UPDATE delivery SET state = 'sent', attempts = attempts + 1, error = NULL WHERE id = ?", id);
          } catch (error) {
            const pause = error instanceof Refused || error instanceof ForbiddenAddress ? undefined : PAUSES[attempts];
            this.#db.run(
              "UPDATE delivery SET state = ?, attempts = attempts + 1, next_at = ?, error = ? WHERE id = ?",
              pause === undefined ? "failed" : "waiting", now + (pause ?? 0), (error as Error).message.slice(0, 300), id,
            );
          }
        }),
      );
    }
  }

  async send(kind: "webhook" | "email", target: string, message: AlertMessage): Promise<void> {
    if (kind === "webhook") await this.#post(target, { text: toSlack(message, this.#link(message)) });
    else await this.#write(target, message);
  }

  #link(message: AlertMessage): string {
    return `${this.#options.publicUrl}/${message.slug}${message.issue ? `/issues/${message.issue}` : ""}`;
  }

  async #write(to: string, message: AlertMessage): Promise<void> {
    if (!this.#mail) throw new Refused("no mail server is configured (FAULTLINE_SMTP_URL)");
    const lines = [message.reason, "", [message.title, message.detail].filter(Boolean).join(": "), message.place, "", this.#link(message)];
    await this.#mail.sendMail({
      from: this.#options.mailFrom ?? "faultline@localhost",
      to: { name: "", address: to },
      subject: `[${message.project}] ${HEADLINES[message.kind]}: ${message.title}`.replace(/\s+/g, " ").slice(0, 200),
      text: lines.filter((line, index) => line !== "" || lines[index - 1] !== "").join("\n"),
      headers: { "Auto-Submitted": "auto-generated" },
    });
  }

  #post(target: string, body: unknown): Promise<void> {
    const url = parseTarget(target, this.#options.allowedHosts);
    const host = hostOf(url);
    // An address in the URL is connected to without a lookup.
    if (isIP(host) !== 0 && !isPublicAddress(host) && !this.#options.allowedHosts.has(host)) throw new ForbiddenAddress(host);
    const content = JSON.stringify(body);
    return new Promise((resolve, reject) => {
      const request = (url.protocol === "https:" ? https : http).request(
        url,
        {
          method: "POST",
          agent: false,
          lookup: publicLookup(this.#options.allowedHosts),
          signal: AbortSignal.timeout(this.#options.timeout ?? 10_000),
          headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(content), "User-Agent": "faultline" },
        },
        (response) => {
          response.resume();
          const status = response.statusCode ?? 0;
          // Redirects are not followed, since they could lead anywhere.
          if (status >= 200 && status < 300) resolve();
          else if (status === 408 || status === 429 || status >= 500) reject(new Error(`the webhook answered with ${status}`));
          else reject(new Refused(`the webhook answered with ${status}`));
          request.destroy();
        },
      );
      request.on("error", (error) => reject(error.name === "TimeoutError" || error.name === "AbortError" ? new Error("the webhook did not answer in time") : error));
      request.end(content);
    });
  }
}

/** Slack reads `<...>` as links and mentions, so text from an event must not contain any. */
const escape = (text: string): string => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replace(/[*_~`]/g, "\u200b$&");

function toSlack(message: AlertMessage, link: string): string {
  const what = [message.title, message.detail].filter(Boolean).join(": ").slice(0, 300);
  return [
    `*${HEADLINES[message.kind]}* in ${escape(message.project)}: <${link}|${escape(what).replaceAll("|", "/")}>`,
    message.place && escape(message.place),
    escape(message.reason),
  ].filter(Boolean).join("\n");
}
