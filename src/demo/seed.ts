import { readFileSync } from "node:fs";
import { Processor } from "../process/processor.ts";
import { Scrubber } from "../privacy/scrub.ts";
import { readEvent } from "../protocol/event.ts";
import { readDebugId } from "../sourcemaps/inject.ts";
import { SourceMap } from "../sourcemaps/map.ts";
import { Symbolicator } from "../sourcemaps/symbolicate.ts";
import { saveBuildFile, StoredBuildFiles } from "../store/builds.ts";
import type { Db } from "../store/db.ts";
import { note } from "../store/groups.ts";
import { latestRelease } from "../store/releases.ts";

/**
 * Two weeks in the life of an invented tea shop. Everything goes through the same steps as real events. The errors of the
 * web page and its server use the real source maps of the shop that the demo starts.
 */
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** So that every start of the demo tells the same story. */
let seed = 7;
function random(): number {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
}
const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)]!;

const PEOPLE = ["ann", "bo", "cleo", "dario", "elif", "finn", "gia", "hugo", "ines", "jo", "kim", "lena", "milo", "nora", "omar", "pia", "quinn", "rosa", "sami", "tess"].map((name) => `${name}@example.com`);
const AGENTS = [
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36",
  "Mozilla/5.0 (iPhone; CPU iPhone OS 26_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.1 Mobile/15E148 Safari/604.1",
  "Mozilla/5.0 (X11; Linux x86_64; rv:146.0) Gecko/20100101 Firefox/146.0",
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15",
];

export const RELEASES = { first: "tea-shop@2.2.0", second: "tea-shop@2.3.0", third: "tea-shop@2.3.1", bad: "tea-shop@2.4.0", current: "tea-shop@2.4.1" };

interface Template {
  project: number;
  /** Events in an hour, `ago` hours before now. */
  rate(ago: number): number;
  event(): Record<string, unknown>;
}

interface Code {
  file: string;
  code: string;
  fn: string;
}

export function seedDemo(db: Db, projects: { shop: number; warehouse: number }, users: { ines: number; jonas: number }, folder: URL, now: number): number {
  const page = { url: "http://127.0.0.1/assets/shop.js", ...readBuild(new URL("assets/shop.js", folder)) };
  const server = { url: "/srv/tea-shop/shop.mjs", ...readBuild(new URL("shop.mjs", folder)) };
  // Both carry a debug id, so one upload serves all releases.
  saveBuildFile(db, projects.shop, { path: "/assets/shop.js", script: page.script, map: page.map }, now);
  saveBuildFile(db, projects.shop, { path: "/shop.mjs", script: server.script, map: server.map }, now);
  const scripts = [page, server].map(({ url, debugId }) => ({ type: "sourcemap", code_file: url, debug_id: debugId }));
  const maps = new Map([[page, new SourceMap(page.map)], [server, new SourceMap(server.map)]]);
  const frames = (build: typeof page, stack: Code[]): Record<string, unknown>[] =>
    stack.map(({ file, code, fn }) => {
      const place = maps.get(build)!.findBuilt(file, code);
      if (!place) throw new Error(`the demo expects "${code}" in ${file}`);
      return { filename: build.url, function: fn, lineno: place.line + 1, colno: place.column + 1, in_app: true };
    }).reverse();

  const version = (ago: number): string => (ago > 9 * 24 ? RELEASES.first : ago > 5 * 24 ? RELEASES.second : ago > 26 ? RELEASES.third : RELEASES.bad);
  const daily = (ago: number): number => {
    const hour = new Date(now - ago * HOUR).getUTCHours();
    return 0.25 + 0.75 * Math.max(0, Math.sin(((hour - 5) / 24) * 2 * Math.PI));
  };
  const web = (exception: Record<string, unknown>, crumbs: string[]) => (): Record<string, unknown> => ({
    platform: "javascript",
    environment: "production",
    user: { email: pick(PEOPLE) },
    request: { url: `https://tea.example/${pick(["", "basket", "basket", "offers"])}`, headers: { "User-Agent": pick(AGENTS) } },
    sdk: { name: "sentry.javascript.browser", version: "11.29.0" },
    breadcrumbs: crumbs.map((message, index) => ({ category: message.startsWith("/") ? "navigation" : "ui.click", message, level: "info", index })),
    exception: { values: [{ mechanism: { type: "onerror", handled: false }, ...exception }] },
  });
  const node = (values: () => Record<string, unknown>[], transaction = "POST /api/order") => (): Record<string, unknown> => ({
    platform: "node",
    environment: "production",
    transaction,
    server_name: pick(["web-1", "web-2"]),
    user: { email: pick(PEOPLE) },
    contexts: { runtime: { name: "node", version: "v22.24.0" }, os: { name: "Debian GNU/Linux", version: "13" } },
    sdk: { name: "sentry.javascript.node", version: "11.29.0" },
    breadcrumbs: [{ category: "order", message: `order ${Math.floor(10_000 + random() * 9000)}: ${1 + Math.floor(random() * 4)} × ${pick(["green", "assam", "mint"])}`, level: "info" }],
    exception: { values: values() },
  });
  const python = (type: string, value: () => string, stack: { fn: string; file: string; line: number; code: string; before?: string[]; vars?: Record<string, string> }[], transaction: string) => (): Record<string, unknown> => ({
    platform: "python",
    environment: "production",
    release: "warehouse@0.9.2",
    transaction,
    server_name: "warehouse-1",
    contexts: { runtime: { name: "CPython", version: "3.13.1" } },
    sdk: { name: "sentry.python.flask", version: "3.1.0" },
    exception: {
      values: [{
        type, value: value(), mechanism: { type: "flask", handled: false },
        stacktrace: { frames: stack.map(({ fn, file, line, code, before = [], vars }) => ({ function: fn, filename: file, module: file.replace(/\.py$/, "").replaceAll("/", "."), lineno: line, context_line: code, pre_context: before, post_context: [], in_app: !file.startsWith("flask/"), vars })).reverse() },
      }],
    },
  });

  const order = (): number => 10_000 + Math.floor(random() * 9000);
  const { shop, warehouse } = projects;
  const templates: Template[] = [
    {
      project: shop, rate: (ago) => 1.6 * daily(ago),
      event: web({ type: "TypeError", value: "Cannot destructure property 'amount' of 'e.price' as it is undefined.", stacktrace: { frames: frames(page, [
        { file: "shop/page.ts", code: "{ amount } = item", fn: "$s" }, { file: "shop/page.ts", code: "sum + priceOf(item)", fn: "?" }, { file: "shop/page.ts", code: "this.#items.reduce", fn: "Fs.total" },
      ]) } }, ["/basket", "button#offer"]),
    },
    {
      project: shop, rate: (ago) => 0.35 * daily(ago),
      event: web({ type: "TypeError", value: "Cannot read properties of null (reading 'classList')", stacktrace: { frames: frames(page, [{ file: "shop/page.ts", code: "menu!.classList", fn: "HTMLButtonElement.Us" }]) } }, ["/", "button#menu"]),
    },
    {
      project: shop, rate: (ago) => (ago < 26 ? 9 * daily(ago) : 0.5 * daily(ago)),
      event: web({ type: "Error", value: "the order was answered with status 500", stacktrace: { frames: frames(page, [{ file: "shop/page.ts", code: "new Error(`the order", fn: "Gs" }]) } }, ["/basket", "button#order"]),
    },
    {
      project: shop, rate: (ago) => (ago < 26 && ago > 21 ? 55 - 10 * (26 - ago) : 0),
      event: web({ type: "ChunkLoadError", value: "Loading chunk 412 failed.", stacktrace: { frames: [{ filename: "https://tea.example/assets/runtime.9c1f22ab.js", function: "r.f.j", lineno: 1, colno: 3120, in_app: true }] } }, ["/offers"]),
    },
    {
      project: shop, rate: (ago) => (ago < 12 * 24 ? 0.25 : 0),
      event: () => ({ ...web({}, [])(), exception: undefined, level: "warning", message: "ResizeObserver loop completed with undelivered notifications." }),
    },
    {
      project: shop, rate: (ago) => 0.8 * daily(ago),
      event: node(() => {
        const id = order();
        return [
          { type: "Error", value: `provider answered with status 402 for order ${id}`, mechanism: { type: "chained", handled: true, exception_id: 1, parent_id: 0 }, stacktrace: { frames: frames(server, [{ file: "shop/orders.ts", code: "new Error(`provider", fn: "askProvider" }]) } },
          { type: "PaymentError", value: `card declined for order ${id}`, mechanism: { type: "generic", handled: true, exception_id: 0 }, stacktrace: { frames: frames(server, [{ file: "shop/orders.ts", code: "new PaymentError(", fn: "charge" }, { file: "shop/orders.ts", code: "await charge(order)", fn: "placeOrder" }]) } },
        ];
      }),
    },
    {
      project: shop, rate: (ago) => (ago < 9 * 24 ? 0.7 * daily(ago) : 0),
      event: node(() => [{ type: "TypeError", value: "Cannot read properties of undefined (reading 'level')", mechanism: { type: "generic", handled: true }, stacktrace: { frames: frames(server, [{ file: "shop/orders.ts", code: "shelf!.level", fn: "reserveStock" }, { file: "shop/orders.ts", code: "reserveStock(order", fn: "placeOrder" }]) } }]),
    },
    {
      // Resolved after 2.3.1, and back with 2.4.0.
      project: shop, rate: (ago) => (ago > 4.5 * 24 ? 0.6 * daily(ago) : ago < 26 ? 6 * daily(ago) : 0),
      event: node(() => [{ type: "Error", value: `no carrier for postcode ${pick(["0000", "ABC", "SW1A", "99"])}`, mechanism: { type: "generic", handled: true }, stacktrace: { frames: frames(server, [{ file: "shop/orders.ts", code: "new Error(`no carrier", fn: "shippingQuote" }, { file: "shop/orders.ts", code: "await shippingQuote", fn: "placeOrder" }]) } }]),
    },
    {
      project: shop, rate: (ago) => (ago < 74 && ago > 71 ? 28 : 0),
      event: node(() => [{ type: "Error", value: "getaddrinfo EAI_AGAIN payments.example", mechanism: { type: "onunhandledrejection", handled: false }, stacktrace: { frames: [{ filename: "node:dns", module: "dns", function: "GetAddrInfoReqWrap.onlookup", lineno: 122, colno: 26, in_app: false }] } }], "GET /checkout"),
    },
    {
      project: shop, rate: (ago) => 0.15 + (ago < 26 ? 0.5 : 0),
      event: () => ({ ...node(() => [])(), exception: undefined, level: "warning", message: `Payment provider took ${2000 + Math.floor(random() * 6000)} ms for order ${order()}` }),
    },
    {
      project: warehouse, rate: (ago) => 0.5 * daily(ago),
      event: python("KeyError", () => `'${pick(["oolong", "sencha", "rooibos"])}'`, [
        { fn: "shelf_of", file: "warehouse/shelves.py", line: 31, code: "    return SHELVES[sku].position", before: ["def shelf_of(sku: str) -> str:"], vars: { sku: "'oolong'" } },
        { fn: "pick_list", file: "warehouse/picking.py", line: 58, code: "        rows.append((shelf_of(line.sku), line.count))", before: ["    rows = []", "    for line in order.lines:"] },
        { fn: "dispatch_request", file: "flask/app.py", line: 902, code: "        return self.ensure_sync(self.view_functions[rule.endpoint])(**view_args)" },
      ], "/orders/<id>/picking"),
    },
    {
      project: warehouse, rate: (ago) => (ago < 7 ? 26 : 0.7),
      event: python("OperationalError", () => "database is locked", [
        { fn: "book", file: "warehouse/stock.py", line: 74, code: "        connection.execute(UPDATE_LEVEL, (count, sku))", before: ["def book(sku: str, count: int) -> None:", "    with connect() as connection:"], vars: { sku: "'assam'", count: "-3", password: "'not kept'" } },
        { fn: "ship", file: "warehouse/shipping.py", line: 22, code: "    book(parcel.sku, -parcel.count)" },
      ], "/parcels/<id>/ship"),
    },
    {
      project: warehouse, rate: (ago) => 0.3 * daily(ago),
      event: () => ({ platform: "python", environment: "production", release: "warehouse@0.9.2", level: "warning", logger: "stock", logentry: { message: "Stock of %s fell to %d", params: [pick(["green tea", "Assam", "mint"]), Math.floor(random() * 5)] }, sdk: { name: "sentry.python", version: "3.1.0" } }),
    },
  ];

  const waiting: { at: number; project: number; event: Record<string, unknown> }[] = [];
  for (const { project, rate, event } of templates) {
    for (let ago = 14 * 24; ago >= 0; ago--) {
      const expected = rate(ago);
      const count = Math.floor(expected) + (random() < expected % 1 ? 1 : 0);
      for (let i = 0; i < count; i++) {
        // The hour that has just begun has fewer minutes.
        const at = ago === 0 ? now - random() * (now % HOUR) : Math.floor(now / HOUR - ago) * HOUR + random() * HOUR;
        waiting.push({ at: Math.floor(at), project, event: { ...(project === shop && { release: version(ago), debug_meta: { images: scripts } }), ...event() } });
      }
    }
  }
  waiting.sort((a, b) => a.at - b.at);

  const processor = new Processor(db, new Symbolicator(new StoredBuildFiles(db)));
  const scrubber = new Scrubber();
  const issue = (place: string): number => db.get<{ id: number }>("SELECT id FROM issue WHERE place LIKE ? OR title LIKE ?", `${place}%`, `${place}%`)!.id;
  /** What the invented team did, at the time at which they did it. */
  const actions: { at: number; act(): void }[] = [
    { at: now - 11 * DAY, act: () => setStatus(db, issue("ResizeObserver"), "ignored", users.jonas, now - 11 * DAY) },
    { at: now - 6 * DAY, act: () => assign(db, issue("charge in"), users.ines, "Ines Moreau", now - 6 * DAY) },
    { at: now - 4.4 * DAY, act: () => setStatus(db, issue("shippingQuote in"), "resolved", users.jonas, now - 4.4 * DAY, latestRelease(db, shop)?.id) },
    { at: now - 2.8 * DAY, act: () => setStatus(db, issue("GetAddrInfoReqWrap"), "resolved", users.ines, now - 2.8 * DAY) },
    { at: now - 1.5 * DAY, act: () => assign(db, issue("shelf_of in"), users.jonas, "Jonas Weber", now - 1.5 * DAY) },
    { at: Infinity, act: () => undefined },
  ];
  let next = 0;
  for (const { at, act } of actions) {
    for (; next < waiting.length && waiting[next]!.at < at; next++) {
      const { project, event, at: receivedAt } = waiting[next]!;
      const crumbs = event.breadcrumbs as { timestamp?: number }[] | undefined;
      crumbs?.forEach((crumb, index) => (crumb.timestamp = receivedAt / 1000 - (crumbs.length - index) * 1.7));
      const clean = readEvent({ ...event, timestamp: receivedAt / 1000 }, { receivedAt }, scrubber);
      db.run("INSERT INTO inbox (project_id, received_at, body) VALUES (?, ?, ?)", project, receivedAt, JSON.stringify(clean));
    }
    while (processor.run().size > 0);
    act();
  }
  return waiting.length;
}

function readBuild(file: URL): { script: string; map: string; debugId: string | undefined } {
  const [script, map] = [readFileSync(file, "utf8"), readFileSync(new URL(`${file.href}.map`), "utf8")];
  return { script, map, debugId: readDebugId(script, map) };
}

function setStatus(db: Db, issue: number, status: "resolved" | "ignored", user: number, at: number, after?: number): void {
  db.run("UPDATE issue SET status = ?, resolved_at = ?, resolved_after = ? WHERE id = ?", status, status === "resolved" ? Math.floor(at) : null, after, issue);
  const release = after && db.get<{ version: string }>("SELECT version FROM release WHERE id = ?", after)?.version;
  note(db, issue, status, release ? `after ${release}` : "", user, Math.floor(at));
}

function assign(db: Db, issue: number, user: number, name: string, at: number): void {
  db.run("UPDATE issue SET assignee = ? WHERE id = ?", user, issue);
  note(db, issue, "assigned", name, user, Math.floor(at));
}
