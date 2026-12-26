import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { AlertSender } from "../alerts/send.ts";
import type { Config } from "../config.ts";
import { Background } from "../process/background.ts";
import { Db } from "../store/db.ts";
import { Accounts, newToken } from "./accounts.ts";
import { Api } from "./api.ts";
import { Files } from "./files.ts";
import { sendJson } from "./http.ts";
import { Inbox } from "./inbox.ts";
import { Ingest } from "./ingest.ts";
import { Live } from "./live.ts";
import { Uploads } from "./uploads.ts";

export const VERSION = "0.1.0";

export interface Running {
  config: Config;
  db: Db;
  background: Background;
  alerts: AlertSender;
  accounts: Accounts;
  setupToken: string;
  /** The port in use, which matters if any free one was asked for. */
  port: number;
  stop(): Promise<void>;
}

/** Starts the whole server: one process with two threads, one file. */
export async function startServer(config: Config): Promise<Running> {
  const db = new Db(config.file).migrate();
  const background = new Background(config.file);
  background.backlog = db.get<{ count: number }>("SELECT count(*) AS count FROM inbox")!.count;
  const accounts = new Accounts(db);
  const alerts = new AlertSender(db, config);
  const setupToken = newToken();
  const inbox = new Inbox(db, (events) => background.wake(events));
  const ingest = new Ingest({ db, inbox, trustProxy: config.trustProxy, backlog: () => background.backlog });
  const api = new Api({ ...config, db, background, alerts, accounts, setupToken, version: VERSION, changed: (project) => live.changed([project]) });
  const live = new Live(api);
  const uploads = new Uploads(db, background);
  const files = new Files(fileURLToPath(new URL("../../dist/web", import.meta.url)));

  const server = createServer((request, response) => {
    let url: URL;
    try {
      url = new URL(request.url ?? "/", "http://faultline");
    } catch {
      sendJson(response, 400, { error: "the address is not valid" });
      return;
    }
    if (ingest.handle(request, response, url) || api.handle(request, response, url) || live.handle(request, response, url) || uploads.handle(request, response, url)) return;
    if (url.pathname === "/health") sendJson(response, 200, { status: "ok", waiting: background.backlog });
    else if (url.pathname.startsWith("/api/")) sendJson(response, 404, { error: "there is nothing here" });
    else files.handle(request, response, url);
  });
  // Someone who sends a request very slowly must not hold a connection forever.
  server.requestTimeout = 60_000;
  server.headersTimeout = 15_000;

  background.on("trouble", (message) => console.error(message));
  background.on("filed", (projects) => {
    live.changed(projects);
    void alerts.run();
  });
  await listen(server, config);
  background.start();
  const timer = setInterval(() => {
    ingest.flush();
    void alerts.run();
  }, 5000);

  return {
    config, db, background, alerts, accounts, setupToken,
    port: (server.address() as AddressInfo).port,
    async stop() {
      clearInterval(timer);
      live.close();
      const closed = new Promise((resolve) => server.close(resolve));
      // Requests in progress may end, idle connections are closed.
      server.closeIdleConnections();
      setTimeout(() => server.closeAllConnections(), 3000).unref();
      await closed;
      ingest.flush();
      await alerts.stop();
      await background.stop();
      db.close();
    },
  };
}

function listen(server: Server, { host, port }: Config): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      resolve();
    });
  });
}
