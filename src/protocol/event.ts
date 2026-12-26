import { randomUUID } from "node:crypto";
import { REMOVED, type Scrubber } from "../privacy/scrub.ts";
import { isObject } from "./envelope.ts";

/**
 * An event as Faultline keeps it. SDKs in many languages and versions fill the public format in slightly
 * different ways, and anyone can send anything, so nothing after this file looks at the raw JSON.
 */
export interface Event {
  id: string;
  /** Milliseconds since 1970, corrected for a wrong clock on the sender's side. */
  time: number;
  level: Level;
  platform: string;
  release?: string;
  dist?: string;
  environment?: string;
  /** The route, task or function the program was busy with. */
  transaction?: string;
  serverName?: string;
  logger?: string;
  /** Text of an event that is not an exception. The template is the text before its values were filled in. */
  message?: { text: string; template?: string };
  /** From the cause to the exception that was reported. */
  exceptions: Exception[];
  breadcrumbs: Breadcrumb[];
  tags: Record<string, string>;
  user?: User;
  request?: Request;
  contexts: Record<string, unknown>;
  extra: Record<string, unknown>;
  sdk: { name: string; version: string };
  /** Which build each script came from, by its address. */
  scripts: { file: string; debugId: string }[];
  fingerprint?: string[];
  /** Whether anything was cut off to keep the event at a sensible size. */
  shortened?: boolean;
}

export type Level = "fatal" | "error" | "warning" | "info" | "debug";

export interface Exception {
  type: string;
  value: string;
  /** From the caller to the function that failed. */
  frames: Frame[];
  /** Made up by the SDK, for example to attach a stack to a message. */
  synthetic: boolean;
  handled?: boolean;
  id?: number;
  parent?: number;
  isGroup?: boolean;
}

export interface Frame {
  file: string;
  /** The full address, when it says more than `file`. */
  path?: string;
  module?: string;
  fn: string;
  line?: number;
  column?: number;
  inApp: boolean;
  before?: string[];
  code?: string;
  after?: string[];
  vars?: Record<string, unknown>;
  /** Where the frame was in the built file, once a source map has told where it comes from. */
  built?: { file: string; fn: string; line: number; column: number };
}

export interface Breadcrumb {
  time?: number;
  category: string;
  level: Level;
  message: string;
  data?: Record<string, unknown>;
}

export interface User {
  id?: string;
  email?: string;
  username?: string;
  ip?: string;
}

export interface Request {
  url?: string;
  method?: string;
  query?: string;
  headers: [string, string][];
  data?: unknown;
}

const MAX = {
  exceptions: 10,
  /** Of a long stack, the frames next to the crash say more than the ones that started the program. */
  framesNearCrash: 80,
  framesAtStart: 20,
  breadcrumbs: 100,
  tags: 100,
  headers: 60,
  text: 8192,
  codeLine: 400,
  field: 2048,
  /** Values in everything that has no fixed shape: variables, contexts, extra data, request bodies. */
  values: 6000,
  depth: 7,
  keys: 100,
};

export interface Origin {
  /** The id in the envelope headers, which takes precedence. */
  id?: unknown;
  sentAt?: unknown;
  receivedAt: number;
  ip?: string;
}

/** Turns what an SDK sent into an `Event`, without secrets. Never fails: what does not fit is left out. */
export function readEvent(raw: Record<string, unknown>, origin: Origin, scrubber: Scrubber): Event {
  return new Reader(scrubber).event(raw, origin);
}

class Reader {
  readonly #scrubber: Scrubber;
  #values = 0;
  #shortened = false;

  constructor(scrubber: Scrubber) {
    this.#scrubber = scrubber;
  }

  event(raw: Record<string, unknown>, origin: Origin): Event {
    const event: Event = {
      id: readId(origin.id) ?? readId(raw.event_id) ?? randomUUID().replaceAll("-", ""),
      time: readTime(raw.timestamp, origin),
      level: readLevel(raw.level, "error"),
      platform: this.text(raw.platform, 40) || "other",
      exceptions: this.list(raw.exception).filter(isObject).slice(-MAX.exceptions).map((item) => this.exception(item)),
      breadcrumbs: this.list(raw.breadcrumbs).filter(isObject).slice(-MAX.breadcrumbs).map((item) => this.breadcrumb(item)),
      tags: this.tags(raw.tags),
      contexts: this.record(raw.contexts),
      extra: this.record(raw.extra),
      sdk: {
        name: (isObject(raw.sdk) && this.text(raw.sdk.name, 80)) || "unknown",
        version: (isObject(raw.sdk) && this.text(raw.sdk.version, 40)) || "",
      },
      scripts: this.scripts(raw.debug_meta),
    };
    event.release = this.text(raw.release, 200) || undefined;
    event.dist = this.text(raw.dist, 64) || undefined;
    event.environment = this.text(raw.environment, 64) || undefined;
    event.transaction = this.text(raw.transaction, 300) || undefined;
    event.serverName = this.text(raw.server_name, 200) || undefined;
    event.logger = this.text(raw.logger, 100) || undefined;
    event.message = this.message(raw);
    event.user = this.user(raw.user, origin.ip);
    event.request = this.request(raw.request);
    const fingerprint = Array.isArray(raw.fingerprint) ? raw.fingerprint.slice(0, 20).map((part) => this.text(part, 500)) : [];
    if (fingerprint.length > 0) event.fingerprint = fingerprint;
    if (this.#shortened) event.shortened = true;
    return event;
  }

  /** Text without secrets, cut to a length. The order matters: half a token no longer looks like one. */
  text(value: unknown, max: number, kind: "text" | "code" = "text"): string {
    if (typeof value === "number" || typeof value === "boolean") value = String(value);
    if (typeof value !== "string") return "";
    // What is far beyond the limit cannot influence the part that stays.
    const clean = this.#scrubber.text(value.length > max * 4 ? value.slice(0, max * 4) : value, kind);
    if (clean.length <= max) return clean;
    this.#shortened = true;
    return `${clean.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/, "")}…`;
  }

  /** Both `[...]` and `{"values": [...]}` are in use. */
  list(value: unknown): unknown[] {
    if (Array.isArray(value)) return value;
    if (isObject(value)) return Array.isArray(value.values) ? value.values : "type" in value ? [value] : [];
    return [];
  }

  message(raw: Record<string, unknown>): Event["message"] {
    const entry = isObject(raw.logentry) ? raw.logentry : isObject(raw.message) ? raw.message : undefined;
    const template = this.text(entry?.message, MAX.text);
    const formatted = this.text(entry?.formatted, MAX.text) || this.text(raw.message, MAX.text);
    if (!template && !formatted) return undefined;
    const params = Array.isArray(entry?.params) ? entry.params.slice(0, 50).map((value) => this.text(value, 500)) : [];
    const text = formatted || this.text(fill(template, params), MAX.text);
    return template && template !== text ? { text, template } : { text };
  }

  exception(raw: Record<string, unknown>): Exception {
    const mechanism = isObject(raw.mechanism) ? raw.mechanism : {};
    const frames = isObject(raw.stacktrace) && Array.isArray(raw.stacktrace.frames) ? raw.stacktrace.frames.filter(isObject) : [];
    if (frames.length > MAX.framesAtStart + MAX.framesNearCrash) {
      this.#shortened = true;
      frames.splice(MAX.framesAtStart, frames.length - MAX.framesAtStart - MAX.framesNearCrash);
    }
    const result: Exception = {
      type: this.text(raw.type, 200),
      value: this.text(raw.value, MAX.text),
      frames: frames.map((frame) => this.frame(frame)),
      synthetic: mechanism.synthetic === true,
    };
    if (typeof mechanism.handled === "boolean") result.handled = mechanism.handled;
    if (typeof mechanism.exception_id === "number") result.id = mechanism.exception_id;
    if (typeof mechanism.parent_id === "number") result.parent = mechanism.parent_id;
    if (mechanism.is_exception_group === true) result.isGroup = true;
    return result;
  }

  frame(raw: Record<string, unknown>): Frame {
    const path = this.text(raw.abs_path, 1000);
    const file = this.text(raw.filename, 1000) || path;
    const frame: Frame = {
      file,
      fn: this.text(raw.function, 300),
      inApp: typeof raw.in_app === "boolean" ? raw.in_app : !isLibrary(path || file),
    };
    if (path && path !== file) frame.path = path;
    const module = this.text(raw.module, 300);
    if (module) frame.module = module;
    if (typeof raw.lineno === "number") frame.line = raw.lineno;
    if (typeof raw.colno === "number") frame.column = raw.colno;
    if (typeof raw.context_line === "string") {
      frame.code = this.text(raw.context_line, MAX.codeLine, "code");
      frame.before = this.#code(raw.pre_context);
      frame.after = this.#code(raw.post_context);
    }
    const vars = this.record(raw.vars);
    if (Object.keys(vars).length > 0) frame.vars = vars;
    return frame;
  }

  #code(value: unknown): string[] {
    return Array.isArray(value) ? value.slice(0, 10).map((line) => this.text(line, MAX.codeLine, "code")) : [];
  }

  breadcrumb(raw: Record<string, unknown>): Breadcrumb {
    const crumb: Breadcrumb = {
      category: this.text(raw.category, 100) || this.text(raw.type, 100) || "default",
      level: readLevel(raw.level, "info"),
      message: this.text(raw.message, MAX.field),
    };
    const time = parseTime(raw.timestamp);
    if (time !== undefined) crumb.time = time;
    const data = this.record(raw.data);
    if (Object.keys(data).length > 0) crumb.data = data;
    return crumb;
  }

  tags(value: unknown): Record<string, string> {
    const pairs = Array.isArray(value)
      ? value.map((item): [unknown, unknown] => (Array.isArray(item) ? [item[0], item[1]] : isObject(item) ? [item.key, item.value] : ["", ""]))
      : isObject(value)
        ? Object.entries(value)
        : [];
    const tags: Record<string, string> = {};
    for (const [rawKey, rawValue] of pairs.slice(0, MAX.tags)) {
      const key = this.text(rawKey, 64).trim();
      if (!key || key === "__proto__" || this.#scrubber.isUnwantedAddress(key)) continue;
      const text = this.#scrubber.isSensitive(key) ? String(this.#scrubber.hide(key, rawValue) ?? "") : this.text(rawValue, 200);
      if (text) tags[key] = text;
    }
    return tags;
  }

  user(value: unknown, requestIp: string | undefined): User | undefined {
    if (!isObject(value)) return undefined;
    const user: User = {};
    for (const field of ["id", "email", "username"] as const) {
      const text = this.#scrubber.isSensitive(field) ? "" : this.text(value[field], 200);
      if (text) user[field] = text;
    }
    if (!this.#scrubber.isUnwantedAddress("ip_address")) {
      const ip = value.ip_address === "{{auto}}" ? requestIp : this.text(value.ip_address, 64);
      if (ip) user.ip = ip;
    }
    return Object.keys(user).length > 0 ? user : undefined;
  }

  request(value: unknown): Request | undefined {
    if (!isObject(value)) return undefined;
    const request: Request = { headers: [] };
    const headers = Array.isArray(value.headers) ? value.headers : isObject(value.headers) ? Object.entries(value.headers) : [];
    for (const pair of headers.slice(0, MAX.headers)) {
      if (!Array.isArray(pair)) continue;
      const name = this.text(pair[0], 100);
      if (!name || this.#scrubber.isUnwantedAddress(name)) continue;
      const content = Array.isArray(pair[1]) ? pair[1].join(", ") : pair[1];
      request.headers.push([name, this.#scrubber.isSensitive(name) ? REMOVED : this.text(content, 1000)]);
    }
    const method = this.text(value.method, 20);
    if (method) request.method = method;
    const [url, inUrl] = this.text(value.url, MAX.field).split("?", 2);
    if (url) request.url = url;
    const query = this.#query(value.query_string) || this.#query(inUrl);
    if (query) request.query = query;
    const data = this.free(value.data, 0);
    if (data !== undefined && data !== null && data !== "") request.data = data;
    return request.url || request.data !== undefined || request.headers.length > 0 ? request : undefined;
  }

  #query(value: unknown): string {
    const pairs = Array.isArray(value) ? value : isObject(value) ? Object.entries(value) : undefined;
    if (!pairs) return this.text(value, MAX.field);
    return pairs
      .filter((pair): pair is unknown[] => Array.isArray(pair))
      .slice(0, MAX.keys)
      .map(([key, content]) => {
        const name = this.text(key, 100);
        return `${name}=${this.#scrubber.isSensitive(name) ? String(this.#scrubber.hide(name, content)) : this.text(content, 500)}`;
      })
      .join("&");
  }

  scripts(value: unknown): Event["scripts"] {
    const images = isObject(value) && Array.isArray(value.images) ? value.images : [];
    const result: Event["scripts"] = [];
    for (const image of images.slice(0, 500)) {
      if (!isObject(image) || image.type !== "sourcemap") continue;
      const debugId = normalizeDebugId(image.debug_id);
      const file = this.text(image.code_file, 1000);
      if (debugId && file) result.push({ file, debugId });
    }
    return result;
  }

  record(value: unknown): Record<string, unknown> {
    const result = isObject(value) ? this.free(value, 0) : {};
    return isObject(result) ? result : {};
  }

  /** Copies data of any shape, within limits for its size and depth. */
  free(value: unknown, depth: number): unknown {
    if (this.#values++ > MAX.values) {
      this.#shortened = true;
      return undefined;
    }
    if (typeof value === "string") return this.text(value, MAX.field);
    if (typeof value === "number") {
      const digits = String(value);
      const text = digits.length < 13 ? digits : this.#scrubber.text(digits);
      return text === digits ? value : text;
    }
    if (typeof value !== "object" || value === null) return value;
    if (depth >= MAX.depth) {
      this.#shortened = true;
      return "…";
    }
    if (Array.isArray(value)) {
      if (value.length > MAX.keys) this.#shortened = true;
      // Headers and similar lists of pairs carry the name in the first place.
      const [name, content] = value;
      if (value.length === 2 && typeof name === "string" && this.#scrubber.isSensitive(name)) {
        return [name, this.#scrubber.hide(name, content)];
      }
      return value.slice(0, MAX.keys).map((item) => this.free(item, depth + 1));
    }
    const entries = Object.entries(value);
    if (entries.length > MAX.keys) this.#shortened = true;
    const result: Record<string, unknown> = {};
    for (const [name, content] of entries.slice(0, MAX.keys)) {
      if (name === "__proto__" || this.#scrubber.isUnwantedAddress(name)) continue;
      const kept = this.#scrubber.isSensitive(name) ? this.#scrubber.hide(name, content) : this.free(content, depth + 1);
      if (kept !== undefined) result[this.text(name, 200)] = kept;
    }
    return result;
  }
}

const LEVELS: Record<string, Level> = {
  fatal: "fatal", critical: "fatal", error: "error", warning: "warning", warn: "warning", info: "info", log: "info", debug: "debug",
};

function readLevel(value: unknown, otherwise: Level): Level {
  return (typeof value === "string" ? LEVELS[value.toLowerCase()] : undefined) ?? otherwise;
}

/** An id is 32 hexadecimal digits, with or without dashes. */
export function readId(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const id = value.replaceAll("-", "").toLowerCase();
  return /^[0-9a-f]{32}$/.test(id) ? id : undefined;
}

export function normalizeDebugId(value: unknown): string | undefined {
  const id = readId(value);
  return id && `${id.slice(0, 8)}-${id.slice(8, 12)}-${id.slice(12, 16)}-${id.slice(16, 20)}-${id.slice(20)}`;
}

/** Seconds since 1970, or text such as "2026-12-01T10:00:00Z". Text without a time zone is in UTC. */
function parseTime(value: unknown): number | undefined {
  let time = NaN;
  if (typeof value === "number") time = value * 1000;
  else if (typeof value === "string") {
    const zoned = /(?:Z|[+-]\d\d:?\d\d)$/i.test(value) ? value : `${value}Z`;
    time = /^\d+(?:\.\d+)?$/.test(value) ? Number(value) * 1000 : Date.parse(zoned);
  }
  return Number.isFinite(time) && time > 0 && time < 8.64e15 ? Math.round(time) : undefined;
}

const MINUTE = 60_000;

/**
 * Phones and laptops have wrong clocks. The SDK says when, by its own clock, it sent the envelope. The
 * difference to the arrival is the error of that clock, and small differences are just the way here.
 */
function readTime(value: unknown, origin: Origin): number {
  const time = parseTime(value);
  if (time === undefined) return origin.receivedAt;
  const sent = parseTime(origin.sentAt);
  const drift = sent === undefined ? 0 : origin.receivedAt - sent;
  const corrected = Math.abs(drift) > MINUTE ? time + drift : time;
  return Math.min(corrected, origin.receivedAt);
}

/** Fills `%s` and `{}` in a log message. */
function fill(template: string, params: string[]): string {
  if (params.length === 0) return template;
  let next = 0;
  return template.replace(/%[sdifjoO]|\{\d*\}/g, (all) => params[next++] ?? all);
}

export function isLibrary(path: string): boolean {
  return /(?:^|[\\/])(?:node_modules|site-packages|dist-packages|vendor\/bundle)[\\/]|^(?:node|internal|bun|deno):|^<frozen|[\\/]lib[\\/]python\d|^(?:chrome|moz|safari(?:-web)?)-extension:/.test(path);
}

/** The exception that was reported, as opposed to the ones that caused it. */
export function mainException(event: Event): Exception | undefined {
  return event.exceptions.at(-1);
}
