import "../quiet.ts";
/**
 * Measures a running server from the outside: `npm run bench -- --events 100000`.
 *
 * The events are invented, but have the size and shape of real ones: a stack of twelve frames with code, breadcrumbs,
 * request headers, and one of 200 bugs. The sender is a process of its own, but shares the machine with the server.
 */
import { fork, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { Agent, request } from "node:http";
import { cpus, tmpdir, totalmem } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { gzipSync } from "node:zlib";
import { Db } from "../store/db.ts";
import { listIssues, readIssue, readStoredEvent } from "../store/issues.ts";
import { createProject } from "../store/projects.ts";

const PORT = 9565;

function makeEvent(index: number): Record<string, unknown> {
  const bug = index % 200;
  const frame = (depth: number, inApp: boolean): Record<string, unknown> => ({
    filename: inApp ? `src/shop/module${(bug + depth) % 40}.js` : `node_modules/framework/lib/step${depth}.js`,
    function: `${inApp ? "handle" : "run"}Step${depth}Of${inApp ? bug : 0}`, lineno: 20 + depth + (index % 3), colno: 14, in_app: inApp,
    pre_context: ["function handle(order) {", "  const items = order.items ?? [];", "  if (items.length === 0) {", "    return undefined;", "  }"],
    context_line: `  return items.map((item) => priceOf(item, ${depth})).reduce(sum, 0);`,
    post_context: ["}", "", "export function priceOf(item, rate) {", "  const { amount } = item.price;", "  return amount * rate;"],
  });
  return {
    event_id: crypto.randomUUID().replaceAll("-", ""), timestamp: Date.now() / 1000, platform: "node", level: "error",
    release: `shop@1.${Math.floor(index / 20_000)}.0`, environment: "production", server_name: `web-${index % 4}`, transaction: `POST /api/step/${bug % 20}`,
    user: { id: String(index % 5000), email: `person${index % 5000}@example.com` },
    tags: { plan: index % 3 === 0 ? "pro" : "free", region: ["eu", "us", "asia"][index % 3] },
    contexts: { runtime: { name: "node", version: "v22.24.0" }, os: { name: "Linux", version: "6.1" } },
    request: { url: `https://shop.example/basket/${index % 50}`, method: "POST", headers: { Host: "shop.example", "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36", Accept: "application/json", Cookie: "session=abc", "X-Request-Id": crypto.randomUUID() } },
    breadcrumbs: Array.from({ length: 10 }, (_, step) => ({ timestamp: Date.now() / 1000 - step, category: "fetch", message: `step ${step}`, data: { method: "GET", url: `/api/items/${(index * 7 + step) % 1000}`, status_code: 200 } })),
    exception: { values: [{ type: "TypeError", value: `Cannot read properties of undefined (reading 'amount') of order ${index}`, mechanism: { type: "generic", handled: false }, stacktrace: { frames: Array.from({ length: 12 }, (_, depth) => frame(depth, depth > 6)) } }] },
    sdk: { name: "sentry.javascript.node", version: "11.29.0" },
  };
}

interface Task {
  events: number;
  connections: number;
  path: string;
}

/** In the sending process: sends all events and reports how long the server took to confirm each. */
async function sendAll({ events, connections, path }: Task): Promise<{ seconds: number; latencies: number[]; bytes: number; failed: number }> {
  const agent = new Agent({ keepAlive: true, maxSockets: connections });
  const latencies: number[] = [];
  let next = 0;
  let bytes = 0;
  let failed = 0;
  const worker = async (): Promise<void> => {
    while (next < events) {
      const event = makeEvent(next++);
      const body = gzipSync(`{"event_id":"${event.event_id as string}"}\n{"type":"event"}\n${JSON.stringify(event)}\n`, { level: 1 });
      bytes += body.length;
      const started = performance.now();
      const status = await new Promise<number>((resolve, reject) => {
        const outgoing = request({ host: "127.0.0.1", port: PORT, path, method: "POST", agent, headers: { "Content-Encoding": "gzip", "Content-Length": body.length } }, (response) => {
          response.resume().on("end", () => resolve(response.statusCode ?? 0));
        });
        outgoing.on("error", reject).end(body);
      });
      latencies.push(performance.now() - started);
      if (status !== 200) failed++;
    }
  };
  const started = performance.now();
  await Promise.all(Array.from({ length: connections }, worker));
  agent.destroy();
  return { seconds: (performance.now() - started) / 1000, latencies, bytes, failed };
}

const memory = (pid: number): number => Number(/VmRSS:\s+(\d+)/.exec(readFileSync(`/proc/${pid}/status`, "utf8"))?.[1] ?? 0) / 1000;
const time = <T>(work: () => T): [T, number] => {
  const started = performance.now();
  const result = work();
  return [result, performance.now() - started];
};
const round = (value: number): string => Math.round(value).toLocaleString("en");

async function main(): Promise<void> {
  const { values } = parseArgs({ options: { events: { type: "string", default: "100000" }, connections: { type: "string", default: "32" } } });
  const [events, connections] = [Number(values.events), Number(values.connections)];
  const folder = mkdtempSync(join(tmpdir(), "faultline-bench-"));
  const file = join(folder, "bench.db");
  const db = new Db(file).migrate();
  const { id: project, key } = createProject(db, "Bench", { eventsPerMinute: 1_000_000_000 });
  const waiting = (): number => db.get<{ count: number }>("SELECT count(*) AS count FROM inbox")!.count;

  const extension = import.meta.url.endsWith(".ts") ? "ts" : "js";
  const server = spawn(process.execPath, [fileURLToPath(new URL(`../cli.${extension}`, import.meta.url)), "start", "--port", String(PORT), "--data", file], { stdio: ["ignore", "pipe", "inherit"] });
  try {
    await new Promise<void>((resolve) => server.stdout.once("data", () => resolve()));
    const idle = memory(server.pid!);
    let highest = idle;
    const watch = setInterval(() => (highest = Math.max(highest, memory(server.pid!))), 200);

    console.log(`Node ${process.version}, ${cpus().length} × ${cpus()[0]?.model}, ${Math.round(totalmem() / 1e9)} GB. ${round(events)} events over ${connections} connections.`);
    const sender = fork(fileURLToPath(import.meta.url), ["--send"]);
    const began = performance.now();
    const result = await new Promise<Awaited<ReturnType<typeof sendAll>>>((resolve, reject) => {
      sender.once("message", (message) => resolve(message as Awaited<ReturnType<typeof sendAll>>));
      sender.once("error", reject);
      sender.send({ events, connections, path: `/api/${project}/envelope/?sentry_key=${key}` } satisfies Task);
    });
    const left = waiting();
    while (waiting() > 0) await new Promise((resolve) => setTimeout(resolve, 50));
    const filed = (performance.now() - began) / 1000;
    clearInterval(watch);

    const sorted = result.latencies.sort((a, b) => a - b);
    const at = (share: number): string => `${sorted[Math.floor((sorted.length - 1) * share)]!.toFixed(1)} ms`;
    const stored = db.get<{ count: number; bytes: number }>("SELECT count(*) AS count, sum(length(body)) AS bytes FROM event")!;
    db.all("PRAGMA wal_checkpoint(TRUNCATE)");
    const size = statSync(file).size;
    console.log(`confirmed   ${round(events / result.seconds)} events per second, median ${at(0.5)}, 99% within ${at(0.99)}, longest ${at(1)}, ${result.failed} refused`);
    console.log(`filed       ${round(stored.count / filed)} events per second, ${round(left)} were still waiting when the last one was confirmed`);
    console.log(`request     ${round(result.bytes / events)} bytes per event, compressed by the sender`);
    console.log(`memory      ${round(idle)} MB idle, ${round(highest)} MB at most`);
    console.log(`file        ${round(size / 1e6)} MB, ${round(size / stored.count)} bytes per event, of which ${round(stored.bytes / stored.count)} are its content`);

    const now = Date.now();
    const [, list] = time(() => listIssues(db, project, { search: "is:open", user: 1, range: "7d", sort: "recent", page: 0, now }));
    const [, search] = time(() => listIssues(db, project, { search: "release:1.2 url:basket/7 user:person1*", user: 1, range: "7d", sort: "recent", page: 0, now }));
    const [, issue] = time(() => readIssue(db, 1, "7d", now));
    const [, event] = time(() => readStoredEvent(db, 1, "latest"));
    console.log(`queries     issue list ${list.toFixed(1)} ms, search with three conditions ${search.toFixed(1)} ms, issue ${issue.toFixed(1)} ms, event ${event.toFixed(1)} ms`);
  } finally {
    await new Promise((resolve) => {
      server.once("exit", resolve);
      server.kill();
    });
    db.close();
    rmSync(folder, { recursive: true });
  }
}

if (process.argv.includes("--send")) {
  process.once("message", (task: Task) => void sendAll(task).then((result) => process.send!(result, () => process.exit())));
} else {
  await main();
}
