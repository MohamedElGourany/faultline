import { createHash, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { AlertSender } from "../alerts/send.ts";
import { parseTarget } from "../alerts/address.ts";
import type { SplitBy } from "../grouping/fingerprint.ts";
import type { Background } from "../process/background.ts";
import { isObject, parseObject } from "../protocol/envelope.ts";
import type { Db } from "../store/db.ts";
import { note } from "../store/groups.ts";
import { listEvents, listIssues, RANGES, readIssue, readStoredEvent, type EventDetails, type Range, type Sort } from "../store/issues.ts";
import { createKey, createProject, findProject, findProjectBySlug, listProjects, type Project, type ProjectSettings } from "../store/projects.ts";
import { isAfter, latestRelease, listReleases } from "../store/releases.ts";
import { SearchError } from "../store/search.ts";
import { Accounts, hashToken, newToken, type Session } from "./accounts.ts";
import { clientAddress, HttpError, readBody, sendJson } from "./http.ts";

export interface ApiOptions {
  db: Db;
  background: Background;
  alerts: AlertSender;
  accounts: Accounts;
  publicUrl: string;
  trustProxy: boolean;
  allowedHosts: ReadonlySet<string>;
  /** Shown on the terminal while there is no account, so that only whoever started the server can create the first. */
  setupToken: string;
  version: string;
  /** Called when people have changed issues of a project, so that others see it. */
  changed(project: number): void;
}

interface Context {
  request: IncomingMessage;
  response: ServerResponse;
  query: URLSearchParams;
  params: string[];
  body: Record<string, unknown>;
  /** Only missing in the routes that work without an account. */
  session: Session;
}

type Handler = (context: Context) => unknown;
interface Route {
  method: string;
  pattern: RegExp;
  access: "anyone" | "member" | "admin";
  handler: Handler;
}

const COOKIE = "faultline_session";
const MAX_BODY = 100_000;

/** The interface behind the web app. */
export class Api {
  readonly #options: ApiOptions;
  readonly #routes: Route[] = [];

  constructor(options: ApiOptions) {
    this.#options = options;
    this.#accountRoutes();
    this.#projectRoutes();
    this.#issueRoutes();
  }

  handle(request: IncomingMessage, response: ServerResponse, url: URL): boolean {
    if (!url.pathname.startsWith("/api/web/")) return false;
    void this.#answer(request, response, url);
    return true;
  }

  session(request: IncomingMessage): Session | undefined {
    return this.#options.accounts.session(readCookie(request, COOKIE));
  }

  /** The project with this name, if this person may see it. Whether it exists at all is not told to others. */
  projectFor(session: Session, slug: string): Project {
    const project = findProjectBySlug(this.#options.db, slug);
    if (!project || !this.#mayUse(session, project.id)) throw new HttpError(404, "There is no such project, or you are not a member.");
    return project;
  }

  #mayUse(session: Session, project: number): boolean {
    return session.user.isAdmin || Boolean(this.#options.db.get("SELECT 1 FROM member WHERE project_id = ? AND user_id = ?", project, session.user.id));
  }

  async #answer(request: IncomingMessage, response: ServerResponse, url: URL): Promise<void> {
    try {
      const path = url.pathname.slice("/api/web".length);
      const matching = this.#routes.filter((route) => route.pattern.test(path));
      const route = matching.find((candidate) => candidate.method === request.method);
      if (!route) throw new HttpError(matching.length > 0 ? 405 : 404, "There is nothing here.");

      const session = this.session(request);
      if (request.method !== "GET") this.#checkOrigin(request, route.access === "anyone" ? undefined : session);
      if (route.access !== "anyone" && !session) throw new HttpError(401, "Please log in.");
      if (route.access === "admin" && !session?.user.isAdmin) throw new HttpError(403, "Only administrators can do this.");

      const raw = request.method === "GET" || request.method === "DELETE" ? undefined : await readBody(request, MAX_BODY);
      const body = raw && raw.length > 0 ? parseObject(raw) : {};
      if (!body) throw new HttpError(400, "The request is not a JSON object.");
      const params = route.pattern.exec(path)!.slice(1).map(decode);
      const result = await route.handler({ request, response, query: url.searchParams, params, body, session: session! });
      sendJson(response, 200, result ?? {});
    } catch (error) {
      const status = error instanceof HttpError ? error.status : error instanceof SearchError ? 400 : ((error as { status?: number }).status ?? 500);
      if (status === 500) console.error(`${request.method} ${url.pathname}:`, error);
      if (!request.complete) response.setHeader("Connection", "close");
      sendJson(response, status, { error: status === 500 ? "Something went wrong on the server. Its log says more." : (error as Error).message });
    }
  }

  /**
   * Keeps other sites from acting in the name of someone who is logged in. The browser says where a request comes from,
   * and on top of that every change needs a secret that only our own pages can read.
   */
  #checkOrigin(request: IncomingMessage, session: Session | undefined): void {
    const { origin, host } = request.headers;
    const site = request.headers["sec-fetch-site"];
    const own = origin === undefined || origin === new URL(this.#options.publicUrl).origin || (URL.canParse(origin) && new URL(origin).host === host);
    if (!own || (site !== undefined && site !== "same-origin" && site !== "none")) throw new HttpError(403, "This request came from another site.");
    if (!session) return;
    const given = Buffer.from(String(request.headers["x-csrf-token"] ?? ""));
    const expected = Buffer.from(session.csrf);
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) throw new HttpError(403, "The page is out of date. Reload it and try again.");
  }

  #add(method: string, path: string, access: Route["access"], handler: Handler): void {
    this.#routes.push({ method, pattern: new RegExp(`^${path.replace(/:\w+/g, "([^/]+)")}$`), access, handler });
  }

  #setCookie(response: ServerResponse, token: string): void {
    const secure = this.#options.publicUrl.startsWith("https:") ? "; Secure" : "";
    response.setHeader("Set-Cookie", `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${token ? 30 * 86_400 : 0}${secure}`);
  }

  #accountRoutes(): void {
    const { accounts, db } = this.#options;

    this.#add("GET", "/session", "anyone", ({ session }) => ({
      user: session?.user ?? null,
      csrf: session?.csrf ?? null,
      needsSetup: accounts.empty,
      canMail: this.#options.alerts.canMail,
      version: this.#options.version,
    }));
    this.#add("POST", "/login", "anyone", async ({ body, request, response }) => {
      const { token } = await accounts.login(text(body, "email", 200), text(body, "password", 1000), clientAddress(request, this.#options.trustProxy));
      this.#setCookie(response, token);
    });
    this.#add("POST", "/logout", "member", ({ request, response }) => {
      accounts.logout(readCookie(request, COOKIE) ?? "");
      this.#setCookie(response, "");
    });
    this.#add("POST", "/setup", "anyone", async ({ body, response }) => {
      if (!accounts.empty) throw new HttpError(409, "There is an administrator already.");
      const [given, expected] = [text(body, "token", 200), this.#options.setupToken].map((value) => createHash("sha256").update(value).digest());
      if (!timingSafeEqual(given!, expected!)) throw new HttpError(403, "This link is not valid. The server prints the right one when it starts.");
      const invited = accounts.invite(text(body, "email", 200), text(body, "name", 100, ""), true);
      try {
        const { token } = await accounts.acceptInvite(invited.token, text(body, "password", 1000));
        this.#setCookie(response, token);
      } catch (error) {
        db.run("DELETE FROM user WHERE id = ?", invited.user.id);
        throw error;
      }
    });
    this.#add("GET", "/invites/:token", "anyone", ({ params }) => {
      const user = accounts.invited(params[0]!);
      if (!user) throw new HttpError(404, "This link was used already or is too old. Ask for a new one.");
      return { email: user.email, name: user.name };
    });
    this.#add("POST", "/invites/:token", "anyone", async ({ params, body, response }) => {
      const { token } = await accounts.acceptInvite(params[0]!, text(body, "password", 1000));
      this.#setCookie(response, token);
    });

    this.#add("GET", "/people", "admin", () => ({
      people: db.all<Record<string, unknown> & { projects: string }>(
        `SELECT id, email, name, is_admin AS isAdmin, password IS NOT NULL AS active,
                (SELECT json_group_array(slug) FROM member JOIN project ON project.id = project_id WHERE user_id = user.id) AS projects
         FROM user ORDER BY name`,
      ).map((row) => ({ ...row, isAdmin: row.isAdmin === 1, active: row.active === 1, projects: JSON.parse(row.projects) as string[] })),
    }));
    this.#add("POST", "/people", "admin", ({ body }) => {
      const { user, token } = accounts.invite(text(body, "email", 200), text(body, "name", 100, ""), body.isAdmin === true);
      return { id: user.id, link: `${this.#options.publicUrl}/welcome#${token}` };
    });
    this.#add("POST", "/people/:id/link", "admin", ({ params }) => {
      const id = this.#person(params[0]!);
      return { link: `${this.#options.publicUrl}/welcome#${accounts.newLink(id)}` };
    });
    this.#add("DELETE", "/people/:id", "admin", ({ params, session }) => {
      const id = this.#person(params[0]!);
      if (id === session.user.id) throw new HttpError(400, "You cannot remove your own account.");
      db.run("DELETE FROM user WHERE id = ?", id);
    });
  }

  #person(text: string): number {
    const row = this.#options.db.get<{ id: number }>("SELECT id FROM user WHERE id = ?", Number(text) || 0);
    if (!row) throw new HttpError(404, "There is no such person.");
    return row.id;
  }

  #projectRoutes(): void {
    const { db, background, alerts, publicUrl } = this.#options;
    const dsn = (key: string, project: number): string => {
      const url = new URL(publicUrl);
      return `${url.protocol}//${key}@${url.host}${url.pathname.replace(/\/$/, "")}/${project}`;
    };

    this.#add("GET", "/projects", "member", ({ session }) => ({
      projects: listProjects(db).filter((project) => this.#mayUse(session, project.id)).map((project) => ({
        slug: project.slug,
        name: project.name,
        ...db.get<{ open: number }>("SELECT count(*) AS open FROM issue WHERE project_id = ? AND status = 'open'", project.id)!,
        ...db.get<{ lastEvent: number | null }>("SELECT max(last_seen) AS lastEvent FROM issue WHERE project_id = ?", project.id)!,
      })),
    }));
    this.#add("POST", "/projects", "admin", ({ body }) => {
      const project = createProject(db, text(body, "name", 60));
      return { slug: project.slug };
    });

    this.#add("GET", "/projects/:slug", "member", ({ params, session }) => {
      const project = this.projectFor(session, params[0]!);
      const keys = db.all<{ key: string; active: number; created_at: number }>("SELECT key, active, created_at FROM project_key WHERE project_id = ? ORDER BY created_at", project.id);
      return {
        slug: project.slug,
        name: project.name,
        settings: project.settings,
        keys: keys.map(({ key, active, created_at: createdAt }) => ({ key, active: active === 1, createdAt, dsn: dsn(key, project.id) })),
        members: this.#members(project.id),
        channels: db.all<Record<string, unknown>>(
          `SELECT id, kind, target, on_new AS onNew, on_regression AS onRegression, on_spike AS onSpike FROM channel WHERE project_id = ? ORDER BY id`,
          project.id,
        ).map((channel) => ({
          ...channel,
          onNew: channel.onNew === 1, onRegression: channel.onRegression === 1, onSpike: channel.onSpike === 1,
          recent: db.all("SELECT id, state, attempts, error, created_at AS createdAt, next_at AS nextAt, message ->> 'title' AS title FROM delivery WHERE channel_id = ? ORDER BY id DESC LIMIT 5", channel.id as number),
        })),
        uploadTokens: db.all<{ id: Uint8Array }>("SELECT token AS id, name, created_at AS createdAt, used_at AS usedAt FROM upload_token WHERE project_id = ? ORDER BY created_at", project.id)
          .map((row) => ({ ...row, id: Buffer.from(row.id).toString("hex") })),
        builds: db.all("SELECT id, path, release, debug_id AS debugId, bytes, created_at AS createdAt FROM build_file WHERE project_id = ? ORDER BY id DESC LIMIT 50", project.id),
        dropped: db.all("SELECT reason, category, sum(quantity) AS quantity FROM dropped WHERE project_id = ? AND day >= ? GROUP BY 1, 2 ORDER BY 3 DESC LIMIT 50", project.id, Math.floor(Date.now() / 86_400_000) - 30),
        unprocessed: db.all("SELECT id, received_at AS receivedAt, error FROM unprocessed WHERE project_id = ? ORDER BY id DESC LIMIT 20", project.id),
      };
    });
    this.#add("PATCH", "/projects/:slug", "admin", ({ params, body, session }) => {
      const project = this.projectFor(session, params[0]!);
      const settings = readSettings(project.settings, body);
      db.run("UPDATE project SET name = ?, settings = ? WHERE id = ?", body.name === undefined ? project.name : text(body, "name", 60), JSON.stringify(settings), project.id);
    });
    this.#add("DELETE", "/projects/:slug", "admin", async ({ params, session }) => {
      await background.call("deleteProject", this.projectFor(session, params[0]!).id);
    });

    this.#add("POST", "/projects/:slug/keys", "admin", ({ params, session }) => ({ key: createKey(db, this.projectFor(session, params[0]!).id) }));
    this.#add("PATCH", "/projects/:slug/keys/:key", "admin", ({ params, body, session }) => {
      const project = this.projectFor(session, params[0]!);
      db.run("UPDATE project_key SET active = ? WHERE key = ? AND project_id = ?", body.active === true, params[1]!, project.id);
    });
    this.#add("PUT", "/projects/:slug/members/:id", "admin", ({ params, session }) => {
      db.run("INSERT OR IGNORE INTO member (project_id, user_id) VALUES (?, ?)", this.projectFor(session, params[0]!).id, this.#person(params[1]!));
    });
    this.#add("DELETE", "/projects/:slug/members/:id", "admin", ({ params, session }) => {
      db.run("DELETE FROM member WHERE project_id = ? AND user_id = ?", this.projectFor(session, params[0]!).id, this.#person(params[1]!));
    });

    this.#add("POST", "/projects/:slug/channels", "admin", ({ params, body, session }) => {
      const project = this.projectFor(session, params[0]!);
      const kind = oneOf(body.kind, ["webhook", "email"] as const, "kind");
      const target = text(body, "target", 1000).trim();
      if (kind === "webhook") {
        try {
          parseTarget(target, this.#options.allowedHosts);
        } catch (error) {
          throw new HttpError(400, (error as Error).message);
        }
      } else if (!/^[^\s@<>,;"]+@[^\s@<>,;"]+$/.test(target)) throw new HttpError(400, "That is not an email address.");
      const { lastInsertRowid: id } = db.run(
        "INSERT INTO channel (project_id, kind, target, on_new, on_regression, on_spike, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
        project.id, kind, target, body.onNew !== false, body.onRegression !== false, body.onSpike !== false, Date.now(),
      );
      return { id };
    });
    this.#add("DELETE", "/projects/:slug/channels/:id", "admin", ({ params, session }) => {
      db.run("DELETE FROM channel WHERE id = ? AND project_id = ?", Number(params[1]) || 0, this.projectFor(session, params[0]!).id);
    });
    this.#add("POST", "/projects/:slug/channels/:id/test", "admin", async ({ params, session }) => {
      const project = this.projectFor(session, params[0]!);
      const channel = db.get<{ kind: "webhook" | "email"; target: string }>("SELECT kind, target FROM channel WHERE id = ? AND project_id = ?", Number(params[1]) || 0, project.id);
      if (!channel) throw new HttpError(404, "There is no such channel.");
      try {
        await alerts.send(channel.kind, channel.target, { kind: "test", project: project.name, slug: project.slug, title: "This is how an alert arrives", detail: "", place: "", reason: `${session.user.name} asked for it.` });
      } catch (error) {
        throw new HttpError(502, `It did not work: ${(error as Error).message}`);
      }
    });

    this.#add("POST", "/projects/:slug/upload-tokens", "admin", ({ params, body, session }) => {
      const token = `fl_${newToken()}`;
      db.run("INSERT INTO upload_token (token, project_id, name, created_at) VALUES (?, ?, ?, ?)", hashToken(token), this.projectFor(session, params[0]!).id, text(body, "name", 60), Date.now());
      return { token };
    });
    this.#add("DELETE", "/projects/:slug/upload-tokens/:id", "admin", ({ params, session }) => {
      db.run("DELETE FROM upload_token WHERE token = ? AND project_id = ?", Buffer.from(params[1]!, "hex"), this.projectFor(session, params[0]!).id);
    });

    this.#add("GET", "/projects/:slug/releases", "member", ({ params, session }) => {
      const project = this.projectFor(session, params[0]!);
      const releases = listReleases(db, project.id).slice(-200).sort((a, b) => (isAfter(a, b) ? -1 : 1)).slice(0, 50);
      return {
        releases: releases.map((release) => ({
          version: release.version,
          firstSeen: release.first_seen,
          ...db.get<{ events: number; lastSeen: number }>(
            "SELECT count(*) AS events, coalesce(max(received_at), 0) AS lastSeen FROM event WHERE project_id = ? AND release_id = ?", project.id, release.id,
          )!,
          newIssues: db.all("SELECT id, title, detail, status, events FROM issue WHERE first_release = ? ORDER BY events DESC LIMIT 10", release.id),
          newCount: db.get<{ count: number }>("SELECT count(*) AS count FROM issue WHERE first_release = ?", release.id)!.count,
        })),
      };
    });
  }

  /** Everyone who can be given an issue: the members, and the administrators, who see all projects. */
  #members(project: number): { id: number; name: string; email: string; isAdmin: boolean; isMember: boolean }[] {
    return this.#options.db.all<{ id: number; name: string; email: string; isAdmin: number; isMember: number }>(
      `SELECT id, name, email, is_admin AS isAdmin, EXISTS (SELECT 1 FROM member WHERE project_id = ? AND user_id = user.id) AS isMember
       FROM user WHERE is_admin = 1 OR isMember ORDER BY name`,
      project,
    ).map((row) => ({ ...row, isAdmin: row.isAdmin === 1, isMember: row.isMember === 1 }));
  }

  #issueRoutes(): void {
    const { db, background, changed } = this.#options;
    const issueFor = (session: Session, id: unknown): { id: number; project: number } => {
      const row = db.get<{ id: number; project_id: number }>("SELECT id, project_id FROM issue WHERE id = ?", Number(id) || 0);
      if (!row || !this.#mayUse(session, row.project_id)) throw new HttpError(404, "There is no such issue. It may have been merged or deleted.");
      return { id: row.id, project: row.project_id };
    };
    const issuesFor = (session: Session, body: Record<string, unknown>): { id: number; project: number }[] => {
      if (!Array.isArray(body.issues) || body.issues.length === 0 || body.issues.length > 200) throw new HttpError(400, "Choose between 1 and 200 issues.");
      return body.issues.map((id) => issueFor(session, id));
    };
    const range = (query: URLSearchParams): Range => {
      const value = query.get("range") ?? "7d";
      return value in RANGES ? (value as Range) : "7d";
    };

    this.#add("GET", "/projects/:slug/issues", "member", ({ params, query, session }) => {
      const project = this.projectFor(session, params[0]!);
      const sort = query.get("sort") ?? "recent";
      return listIssues(db, project.id, {
        search: query.get("search") ?? "",
        user: session.user.id,
        range: range(query),
        sort: ["recent", "new", "events", "users"].includes(sort) ? (sort as Sort) : "recent",
        page: Math.min(Math.max(0, Math.floor(Number(query.get("page")) || 0)), 1000),
        now: Date.now(),
      });
    });

    this.#add("POST", "/issues/status", "member", ({ body, session }) => {
      const status = oneOf(body.status, ["open", "resolved", "ignored"] as const, "status");
      const issues = issuesFor(session, body);
      const now = Date.now();
      db.transaction(() => {
        for (const { id, project } of issues) {
          const after = status === "resolved" && body.inNextRelease === true ? latestRelease(db, project) : undefined;
          const { changes } = db.run(
            "UPDATE issue SET status = ?, resolved_at = ?, resolved_after = ? WHERE id = ? AND (status != ? OR resolved_after IS NOT ?)",
            status, status === "resolved" ? now : null, after?.id, id, status, after?.id,
          );
          if (changes > 0) note(db, id, status === "open" ? "reopened" : status, after ? `after ${after.version}` : "", session.user.id, now);
        }
      });
      issues.forEach((issue) => changed(issue.project));
    });

    this.#add("POST", "/issues/assignee", "member", ({ body, session }) => {
      const issues = issuesFor(session, body);
      const id = body.assignee === null ? null : Number(body.assignee);
      const now = Date.now();
      db.transaction(() => {
        for (const issue of issues) {
          const person = id === null ? undefined : this.#members(issue.project).find((member) => member.id === id);
          if (id !== null && !person) throw new HttpError(400, "This person is not a member of the project.");
          const { changes } = db.run("UPDATE issue SET assignee = ? WHERE id = ? AND assignee IS NOT ?", id, issue.id, id);
          if (changes > 0) note(db, issue.id, person ? "assigned" : "unassigned", person?.name ?? "", session.user.id, now);
        }
      });
      issues.forEach((issue) => changed(issue.project));
    });

    this.#add("POST", "/issues/merge", "member", async ({ body, session }) => {
      const [target, ...others] = issuesFor(session, body);
      if (others.length === 0) throw new HttpError(400, "Choose at least two issues.");
      if (others.some((issue) => issue.project !== target!.project)) throw new HttpError(400, "Issues of different projects cannot be merged.");
      await background.call("merge", target!.id, others.map((issue) => issue.id), session.user.id);
      changed(target!.project);
      return { id: target!.id };
    });
    this.#add("POST", "/issues/delete", "member", async ({ body, session }) => {
      const issues = issuesFor(session, body);
      await background.call("deleteIssues", issues.map((issue) => issue.id));
      issues.forEach((issue) => changed(issue.project));
    });

    this.#add("GET", "/issues/:id", "member", ({ params, query, session }) => {
      const issue = issueFor(session, params[0]);
      const details = readIssue(db, issue.id, range(query), Date.now())!;
      return { ...details, members: this.#members(issue.project).map(({ id, name }) => ({ id, name })), projectName: findProject(db, issue.project)!.name };
    });
    this.#add("GET", "/issues/:id/events", "member", ({ params, query, session }) => ({
      events: listEvents(db, issueFor(session, params[0]).id, Number(query.get("before")) || Number.MAX_SAFE_INTEGER),
    }));
    this.#add("GET", "/issues/:id/events/:event", "member", async ({ params, session }) => {
      const { id } = issueFor(session, params[0]);
      const which = params[1] === "latest" || params[1] === "oldest" ? params[1] : Number(params[1]) || 0;
      let event = readStoredEvent(db, id, which);
      // The source map may have been uploaded after the event came.
      if (event && looksBuilt(event) && (await background.call("resolve", event.id).catch(() => false))) event = readStoredEvent(db, id, event.id);
      if (!event) throw new HttpError(404, "This event is not stored any more.");
      return event;
    });

    const groupOf = (session: Session, params: string[]): { id: number; project: number } => {
      const issue = issueFor(session, params[0]);
      const row = db.get<{ id: number }>("SELECT id FROM grouping WHERE id = ? AND issue_id = ?", Number(params[1]) || 0, issue.id);
      if (!row) throw new HttpError(404, "There is no such group in this issue.");
      return { id: row.id, project: issue.project };
    };
    this.#add("POST", "/issues/:id/groups/:group/separate", "member", async ({ params, session }) => {
      const group = groupOf(session, params);
      const issue = await background.call("separate", group.id, session.user.id);
      changed(group.project);
      if (issue === undefined) throw new HttpError(400, "This group has no stored events, or is the only one in its issue.");
      return { issue };
    });
    this.#add("POST", "/issues/:id/groups/:group/split", "member", async ({ params, body, session }) => {
      const by: SplitBy = oneOf(body.by, ["message", "callers", "transaction"] as const, "by");
      const group = groupOf(session, params);
      const issues = await background.call("split", group.id, by, session.user.id);
      changed(group.project);
      return { issues };
    });
  }
}

function looksBuilt({ event }: EventDetails): boolean {
  return event.exceptions.some((exception) => exception.frames.some((frame) => !frame.built && frame.column !== undefined && /\.[cm]?js(?:\?|$)/.test(frame.path ?? frame.file)));
}

function readSettings(current: ProjectSettings, body: Record<string, unknown>): ProjectSettings {
  const settings = { ...current };
  const wanted = isObject(body.settings) ? body.settings : {};
  const list = (value: unknown): string[] => {
    if (!Array.isArray(value) || value.length > 100 || !value.every((item) => typeof item === "string" && item.length <= 60)) throw new HttpError(400, "That is not a list of field names.");
    return (value as string[]).map((item) => item.trim()).filter(Boolean);
  };
  const number = (value: unknown, name: string, min: number, max: number): number => {
    if (!Number.isInteger(value) || (value as number) < min || (value as number) > max) throw new HttpError(400, `${name} has to be between ${min} and ${max}.`);
    return value as number;
  };
  if (wanted.removeFields !== undefined) settings.removeFields = list(wanted.removeFields);
  if (wanted.keepFields !== undefined) settings.keepFields = list(wanted.keepFields);
  if (wanted.storeIp !== undefined) settings.storeIp = wanted.storeIp === true;
  if (wanted.retentionDays !== undefined) settings.retentionDays = number(wanted.retentionDays, "The number of days", 1, 3650);
  if (wanted.eventsPerMinute !== undefined) settings.eventsPerMinute = number(wanted.eventsPerMinute, "The number of events", 1, 1_000_000);
  return settings;
}

function text(body: Record<string, unknown>, name: string, max: number, otherwise?: string): string {
  const value = body[name];
  if (value === undefined && otherwise !== undefined) return otherwise;
  if (typeof value !== "string" || (value.trim() === "" && otherwise === undefined)) throw new HttpError(400, `"${name}" is missing.`);
  if (value.length > max) throw new HttpError(400, `"${name}" may have at most ${max} characters.`);
  return value;
}

function oneOf<const T extends string>(value: unknown, choices: readonly T[], name: string): T {
  const found = choices.find((choice) => choice === value);
  if (!found) throw new HttpError(400, `"${name}" has to be one of ${choices.join(", ")}.`);
  return found;
}

function decode(part: string): string {
  try {
    return decodeURIComponent(part);
  } catch {
    throw new HttpError(400, "The address is damaged.");
  }
}

function readCookie(request: IncomingMessage, name: string): string | undefined {
  for (const part of (request.headers.cookie ?? "").split(";")) {
    const [key, value] = part.trim().split("=", 2);
    if (key === name) return value;
  }
  return undefined;
}
