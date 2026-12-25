import type { IncomingMessage, ServerResponse } from "node:http";
import { Scrubber } from "../privacy/scrub.ts";
import { readKey } from "../protocol/auth.ts";
import { decodeBody } from "../protocol/encoding.ts";
import { isObject, parseEnvelope, parseObject, ProtocolError } from "../protocol/envelope.ts";
import { readEvent } from "../protocol/event.ts";
import type { Db } from "../store/db.ts";
import { countDropped, findProjectByKey, type Project } from "../store/projects.ts";
import { clientAddress, readBody, sendJson } from "./http.ts";
import type { Inbox } from "./inbox.ts";
import { RateLimiter } from "./limiter.ts";

const MAX_COMPRESSED = 20_000_000;
const MAX_ENVELOPE = 50_000_000;
const MAX_EVENT = 1_048_576;
/** If processing falls this far behind, SDKs are asked to wait. */
const MAX_BACKLOG = 100_000;

/** Item types and the category under which SDKs count them. */
const CATEGORIES: Record<string, string> = {
  event: "error", transaction: "transaction", span: "span", session: "session", sessions: "session", attachment: "attachment",
  check_in: "monitor", replay_event: "replay", replay_recording: "replay", replay_video: "replay", profile: "profile",
  profile_chunk: "profile_chunk", log: "log_item", trace_metric: "trace_metric", statsd: "metric_bucket", metric_buckets: "metric_bucket",
  feedback: "feedback", user_report: "feedback",
};

/**
 * Faultline keeps errors only. The protocol has a way to say so: a limit for the categories that are not wanted, which may
 * come with any answer. SDKs then stop collecting them, instead of sending what is thrown away.
 */
const NOT_WANTED = `3600:${[...new Set(Object.values(CATEGORIES)), "log_byte", "trace_metric_byte", "profile_chunk_ui", "profile_backend", "profile_ui"].filter((name) => name !== "error").join(";")}:project:not_supported`;

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Expose-Headers": "X-Sentry-Error, X-Sentry-Rate-Limits, Retry-After",
  // Pages of other sites load nothing from here, they only send.
  "Cross-Origin-Resource-Policy": "cross-origin",
};

export interface IngestOptions {
  db: Db;
  inbox: Inbox;
  trustProxy: boolean;
  backlog(): number;
}

/** The two endpoints that SDKs talk to. */
export class Ingest {
  readonly #options: IngestOptions;
  readonly #limiter = new RateLimiter();
  readonly #scrubbers = new Map<number, { settings: string; scrubber: Scrubber }>();
  readonly #dropped = new Map<string, { project: number; reason: string; category: string; quantity: number }>();

  constructor(options: IngestOptions) {
    this.#options = options;
  }

  /** Returns whether the request was for an SDK endpoint. */
  handle(request: IncomingMessage, response: ServerResponse, url: URL): boolean {
    const match = /^\/api\/(\d+)\/(envelope|store)\/?$/.exec(url.pathname);
    if (!match) return false;
    void this.#answer(request, response, url, match[1]!, match[2] as "envelope" | "store");
    return true;
  }

  async #answer(request: IncomingMessage, response: ServerResponse, url: URL, project: string, endpoint: "envelope" | "store"): Promise<void> {
    if (request.method === "OPTIONS") {
      response.writeHead(204, {
        ...CORS,
        "Access-Control-Allow-Methods": "POST",
        "Access-Control-Allow-Headers": "X-Sentry-Auth, X-Requested-With, Content-Type, Content-Encoding, Authorization, Authentication, Origin, Accept",
        "Access-Control-Max-Age": "86400",
      });
      response.end();
      return;
    }
    try {
      if (request.method !== "POST") throw new ProtocolError(405, "only POST is allowed");
      const result = endpoint === "envelope" ? await this.#envelope(request, url, project) : await this.#store(request, url, project);
      sendJson(response, 200, result, { ...CORS, "X-Sentry-Rate-Limits": NOT_WANTED });
    } catch (error) {
      const known = error instanceof ProtocolError ? error : undefined;
      // The event is not on disk, so the sender must not believe that it is.
      if (!known) console.error("could not accept an event:", error);
      const status = known?.status ?? 503;
      const message = known?.message ?? "the event could not be stored";
      const headers: Record<string, string> = { ...CORS, "X-Sentry-Error": message };
      if (error instanceof LimitError) {
        headers["Retry-After"] = String(error.seconds);
        headers["X-Sentry-Rate-Limits"] = `${error.seconds}:error;default:project:${error.reason}, ${NOT_WANTED}`;
      }
      // After an early refusal the rest of the body may still be on its way.
      if (!request.complete) headers.Connection = "close";
      sendJson(response, status, { detail: message }, headers);
    }
  }

  async #envelope(request: IncomingMessage, url: URL, projectId: string): Promise<{ id?: string }> {
    const raw = await readBody(request, MAX_COMPRESSED);
    const { headers, items } = parseEnvelope(await decodeBody(raw, request.headers["content-encoding"], MAX_ENVELOPE));
    const project = this.#authorize(request, url, projectId, headers.dsn);

    let event: Record<string, unknown> | undefined;
    for (const item of items) {
      if (item.type === "event" && !event) {
        if (item.payload.length > MAX_EVENT) {
          this.#drop(project.id, "too large", "error");
          throw new ProtocolError(413, `an event may have ${MAX_EVENT} bytes`);
        }
        event = parseObject(item.payload);
        if (!event) throw new ProtocolError(400, "the event is not a JSON object");
      } else if (item.type === "client_report") {
        this.#report(project.id, item.payload);
      } else {
        this.#drop(project.id, "not supported", CATEGORIES[item.type] ?? "other", Number(item.headers.item_count) || 1);
      }
    }
    if (!event) return typeof headers.event_id === "string" ? { id: headers.event_id } : {};
    return this.#accept(project, event, request, { id: headers.event_id, sentAt: headers.sent_at });
  }

  /** Older SDKs send one event without anything around it. */
  async #store(request: IncomingMessage, url: URL, projectId: string): Promise<{ id?: string }> {
    const project = this.#authorize(request, url, projectId);
    const raw = await readBody(request, MAX_COMPRESSED);
    const body = await decodeBody(raw, request.headers["content-encoding"], MAX_EVENT);
    const event = parseObject(body);
    if (!event) throw new ProtocolError(400, "the event is not a JSON object");
    return this.#accept(project, event, request, {});
  }

  #authorize(request: IncomingMessage, url: URL, projectId: string, dsn?: unknown): Project {
    const project = findProjectByKey(this.#options.db, readKey(request.headers, url.searchParams, projectId, dsn));
    if (!project || String(project.id) !== projectId) throw new ProtocolError(403, "this key does not belong to an active project");
    return project;
  }

  async #accept(project: Project, raw: Record<string, unknown>, request: IncomingMessage, envelope: { id?: unknown; sentAt?: unknown }): Promise<{ id: string }> {
    const wait = this.#limiter.take(project.id, project.settings.eventsPerMinute);
    if (wait > 0) {
      this.#drop(project.id, "rate limit", "error");
      throw new LimitError("too many events in a minute", wait, "events_per_minute");
    }
    if (this.#options.backlog() > MAX_BACKLOG) {
      this.#drop(project.id, "server behind", "error");
      throw new LimitError("the server is busy", 30, "backlog");
    }
    const receivedAt = Date.now();
    const origin = { ...envelope, receivedAt, ip: clientAddress(request, this.#options.trustProxy) };
    // The inbox is a file as well. Whatever must not be stored has to go before this line.
    const event = readEvent(raw, origin, this.#scrubber(project));
    await this.#options.inbox.add(project.id, receivedAt, JSON.stringify(event));
    return { id: event.id };
  }

  #scrubber(project: Project): Scrubber {
    const settings = JSON.stringify(project.settings);
    const known = this.#scrubbers.get(project.id);
    if (known?.settings === settings) return known.scrubber;
    const scrubber = new Scrubber(project.settings);
    this.#scrubbers.set(project.id, { settings, scrubber });
    return scrubber;
  }

  /** SDKs report what they did not send, for example because of `beforeSend` or a rate limit. */
  #report(project: number, payload: Buffer): void {
    const report = payload.length <= 65_536 ? parseObject(payload) : undefined;
    if (!Array.isArray(report?.discarded_events)) return;
    for (const entry of report.discarded_events.slice(0, 100)) {
      if (!isObject(entry) || typeof entry.reason !== "string" || typeof entry.category !== "string") continue;
      const quantity = Number(entry.quantity);
      // Names are letters and underscores in the protocol. Others would only fill the table.
      if (!/^\w{1,40}$/.test(entry.reason) || !/^\w{1,40}$/.test(entry.category) || !(quantity > 0 && quantity < 1e9)) continue;
      this.#drop(project, `SDK: ${entry.reason}`, entry.category, Math.floor(quantity));
    }
  }

  /** Counted in memory first. These numbers are not worth a write for each request. */
  #drop(project: number, reason: string, category: string, quantity = 1): void {
    const key = `${project}\0${reason}\0${category}`;
    const entry = this.#dropped.get(key);
    if (entry) entry.quantity += quantity;
    else if (this.#dropped.size < 1000) this.#dropped.set(key, { project, reason, category, quantity });
  }

  /** Writes the counts of what was dropped. */
  flush(): void {
    if (this.#dropped.size === 0) return;
    const entries = [...this.#dropped.values()];
    this.#dropped.clear();
    this.#options.db.transaction(() => {
      for (const { project, reason, category, quantity } of entries) countDropped(this.#options.db, project, reason, category, quantity);
    });
  }
}

class LimitError extends ProtocolError {
  readonly seconds: number;
  readonly reason: string;

  constructor(message: string, seconds: number, reason: string) {
    super(429, message);
    this.seconds = seconds;
    this.reason = reason;
  }
}
