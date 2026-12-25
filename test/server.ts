import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startServer, type Running } from "../src/server/app.ts";
import type { Config } from "../src/config.ts";
import { createProject, type ProjectSettings } from "../src/store/projects.ts";

export interface TestServer extends Running {
  url: string;
  folder: string;
  addProject(name: string, settings?: Partial<ProjectSettings>): { id: number; slug: string; key: string; dsn: string };
  /** Waits until everything that was accepted is filed. */
  settled(): Promise<void>;
  /** Logs in and returns a function that calls the web interface like the web app does. */
  login(email: string, password: string): Promise<Caller>;
  addPerson(email: string, options?: { admin?: boolean; projects?: number[] }): Promise<Caller>;
}

export type Caller = <T = Record<string, unknown>>(method: string, path: string, body?: unknown, headers?: Record<string, string>) => Promise<{ status: number; body: T }>;

export const PASSWORD = "correct horse battery";

export async function testServer(config: Partial<Config> = {}): Promise<TestServer> {
  const folder = mkdtempSync(join(tmpdir(), "faultline-test-"));
  const running = await startServer({
    host: "127.0.0.1", port: 0, file: join(folder, "data.db"), publicUrl: "http://127.0.0.1", trustProxy: false, allowedHosts: new Set(), ...config,
  });
  const url = `http://127.0.0.1:${running.port}`;
  const { db, accounts } = running;

  const login = async (email: string, password: string): Promise<Caller> => {
    const answer = await fetch(`${url}/api/web/login`, { method: "POST", body: JSON.stringify({ email, password }) });
    if (!answer.ok) throw new Error(`login: ${await answer.text()}`);
    const cookie = answer.headers.getSetCookie()[0]!.split(";")[0]!;
    const { csrf } = (await (await fetch(`${url}/api/web/session`, { headers: { cookie } })).json()) as { csrf: string };
    return async <T>(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
      const response = await fetch(`${url}/api/web${path}`, { method, headers: { cookie, "x-csrf-token": csrf, ...headers }, ...(body !== undefined && { body: JSON.stringify(body) }) });
      return { status: response.status, body: (await response.json()) as T };
    };
  };

  return {
    ...running,
    url,
    folder,
    addProject(name, settings = {}) {
      const project = createProject(db, name, settings);
      return { id: project.id, slug: project.slug, key: project.key, dsn: `http://${project.key}@127.0.0.1:${running.port}/${project.id}` };
    },
    async settled() {
      for (let i = 0; i < 400; i++) {
        if (db.get<{ count: number }>("SELECT count(*) AS count FROM inbox")!.count === 0) return;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      throw new Error("events are still waiting after ten seconds");
    },
    login,
    async addPerson(email, { admin = false, projects = [] } = {}) {
      const { user, token } = accounts.invite(email, email.split("@")[0]!, admin);
      await accounts.acceptInvite(token, PASSWORD);
      for (const project of projects) db.run("INSERT INTO member (project_id, user_id) VALUES (?, ?)", project, user.id);
      return login(email, PASSWORD);
    },
    async stop() {
      await running.stop();
      rmSync(folder, { recursive: true });
    },
  };
}

export function envelope(event: Record<string, unknown>, headers: Record<string, unknown> = {}): string {
  const payload = JSON.stringify(event);
  return `${JSON.stringify(headers)}\n{"type":"event","length":${Buffer.byteLength(payload)}}\n${payload}\n`;
}

export function failure(fn: string, value = "failed", more: Record<string, unknown> = {}): Record<string, unknown> {
  return { platform: "javascript", exception: { values: [{ type: "Error", value, stacktrace: { frames: [{ function: fn, filename: "shop.js", lineno: 3, in_app: true }] } }] }, ...more };
}
