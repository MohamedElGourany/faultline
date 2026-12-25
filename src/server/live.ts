import type { IncomingMessage, ServerResponse } from "node:http";
import type { Api } from "./api.ts";
import { HttpError, sendJson } from "./http.ts";

interface Listener {
  project: number;
  request: IncomingMessage;
  response: ServerResponse;
}

const MAX_LISTENERS = 500;
const PAUSE = 500;

/** Tells open pages that something in their project has changed. They then ask for what they need. */
export class Live {
  readonly #api: Api;
  readonly #listeners = new Set<Listener>();
  readonly #changed = new Set<number>();
  readonly #heartbeat: NodeJS.Timeout;
  #timer: NodeJS.Timeout | undefined;

  constructor(api: Api) {
    this.#api = api;
    this.#heartbeat = setInterval(() => this.#beat(), 20_000);
    this.#heartbeat.unref();
  }

  handle(request: IncomingMessage, response: ServerResponse, url: URL): boolean {
    if (url.pathname !== "/api/live") return false;
    try {
      const session = this.#api.session(request);
      if (!session) throw new HttpError(401, "Please log in.");
      const project = this.#api.projectFor(session, url.searchParams.get("project") ?? "");
      if (this.#listeners.size >= MAX_LISTENERS) throw new HttpError(503, "Too many open pages.");
      const listener = { project: project.id, request, response };
      this.#listeners.add(listener);
      response.on("close", () => this.#listeners.delete(listener));
      // Proxies such as nginx otherwise wait for more before they pass anything on.
      response.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store", "X-Accel-Buffering": "no" });
      response.write(": connected\n\n");
    } catch (error) {
      sendJson(response, error instanceof HttpError ? error.status : 500, { error: (error as Error).message });
    }
    return true;
  }

  /** Many changes in a short time become one message. */
  changed(projects: number[]): void {
    for (const project of projects) this.#changed.add(project);
    this.#timer ??= setTimeout(() => {
      this.#timer = undefined;
      for (const { project, response } of this.#listeners) if (this.#changed.has(project)) response.write("data: changed\n\n");
      this.#changed.clear();
    }, PAUSE).unref();
  }

  #beat(): void {
    for (const { request, response } of this.#listeners) {
      // Whoever was logged out in the meantime hears nothing more.
      if (this.#api.session(request)) response.write(": still here\n\n");
      else response.end();
    }
  }

  close(): void {
    clearInterval(this.#heartbeat);
    clearTimeout(this.#timer);
    for (const { response } of this.#listeners) response.end();
  }
}
