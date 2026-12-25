import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { Accounts, Throttle } from "../src/server/accounts.ts";
import { HttpError } from "../src/server/http.ts";
import type { EventDetails, EventRow, IssueDetails, IssueRow } from "../src/store/issues.ts";
import { Db } from "../src/store/db.ts";
import { envelope, failure, PASSWORD, testServer, type Caller, type TestServer } from "./server.ts";

let server: TestServer;
let project: ReturnType<TestServer["addProject"]>;
let other: ReturnType<TestServer["addProject"]>;
let admin: Caller;
let member: Caller;
beforeAll(async () => {
  server = await testServer();
  project = server.addProject("Shop");
  other = server.addProject("Secret");
  admin = await server.addPerson("admin@example.com", { admin: true });
  member = await server.addPerson("member@example.com", { projects: [project.id] });
});
afterAll(() => server.stop());

async function send(to: { id: number; key: string }, event: Record<string, unknown>): Promise<void> {
  const response = await fetch(`${server.url}/api/${to.id}/envelope/?sentry_key=${to.key}`, { method: "POST", body: envelope(event) });
  expect(response.status).toBe(200);
}
const list = async (search = ""): Promise<IssueRow[]> => {
  await server.settled();
  return (await member<{ issues: IssueRow[] }>("GET", `/projects/${project.slug}/issues?search=${encodeURIComponent(search)}`)).body.issues;
};

describe("logging in", () => {
  test("wants the right password, and does not tell which part was wrong", async () => {
    const login = (email: string, password: string) => fetch(`${server.url}/api/web/login`, { method: "POST", body: JSON.stringify({ email, password }) });
    const [wrong, unknown] = await Promise.all([login("member@example.com", "wrong password"), login("nobody@example.com", "wrong password")]);
    expect([wrong.status, unknown.status]).toEqual([401, 401]);
    expect(await wrong.text()).toBe(await unknown.text());
    const right = await login("Member@Example.com", PASSWORD);
    expect(right.status).toBe(200);
    expect(right.headers.getSetCookie()[0]).toMatch(/HttpOnly; SameSite=Lax/);
  });

  test("slows down after a few wrong attempts, also if they come at once", async () => {
    const attempts = await Promise.all(Array.from({ length: 12 }, () => fetch(`${server.url}/api/web/login`, { method: "POST", body: JSON.stringify({ email: "victim@example.com", password: "guess" }) })));
    const statuses = attempts.map((attempt) => attempt.status);
    expect(statuses.filter((status) => status === 401).length).toBe(5);
    expect(statuses.filter((status) => status === 429).length).toBe(7);
  });

  test("the pause doubles, and ends", () => {
    const throttle = new Throttle();
    const waits: number[] = [];
    for (let i = 0; i < 20; i++) {
      throttle.fail(["account a"], 0);
      waits.push(throttle.wait(["account a"], 0));
    }
    expect(waits.slice(0, 9)).toEqual([0, 0, 0, 0, 1, 2, 4, 8, 16]);
    expect(waits.at(-1)).toBe(900);
    expect(throttle.wait(["account a"], 900_000)).toBe(0);
    expect(throttle.wait(["account b"], 0)).toBe(0);
  });

  test("passwords and tokens are not in the database", () => {
    const row = server.db.get<{ password: string }>("SELECT password FROM user WHERE email = 'member@example.com'")!;
    expect(row.password).toMatch(/^scrypt\$32768\$8\$3\$/);
    expect(JSON.stringify(server.db.all("SELECT hex(token) FROM session"))).not.toContain(PASSWORD);
  });
});

describe("accounts", () => {
  test("a link works once and ends old sessions", async () => {
    const db = new Db(":memory:").migrate();
    const accounts = new Accounts(db);
    const { user, token } = accounts.invite("cleo@example.com", "Cleo", false, 0);
    await expect(accounts.acceptInvite(token, "short", 1)).rejects.toThrow("10 characters");
    const first = await accounts.acceptInvite(token, "a good password", 1);
    expect(accounts.session(first.token, 2)?.user.name).toBe("Cleo");
    await expect(accounts.acceptInvite(token, "a good password", 1)).rejects.toThrow("already");
    const again = accounts.newLink(user.id, 3);
    expect(accounts.invited(again, 8 * 86_400_000)).toBeUndefined();
    await accounts.acceptInvite(again, "another password", 4);
    expect(accounts.session(first.token, 5)).toBeUndefined();
    await expect(accounts.login("cleo@example.com", "a good password", "1.2.3.4", 6)).rejects.toThrow(HttpError);
    expect((await accounts.login("cleo@example.com", "another password", "1.2.3.4", 6)).user.id).toBe(user.id);
  });

  test("two people cannot use one link at the same time", async () => {
    const accounts = new Accounts(new Db(":memory:").migrate());
    const { token } = accounts.invite("cleo@example.com", "Cleo", false);
    const results = await Promise.allSettled([accounts.acceptInvite(token, "password one"), accounts.acceptInvite(token, "password two")]);
    expect(results.map((result) => result.status).sort()).toEqual(["fulfilled", "rejected"]);
  });

  test("the first account needs the token from the terminal, and only the first", async () => {
    const fresh = await testServer();
    const setup = (token: string) => fetch(`${fresh.url}/api/web/setup`, { method: "POST", body: JSON.stringify({ token, email: "me@example.com", name: "Me", password: PASSWORD }) });
    expect((await setup("wrong")).status).toBe(403);
    expect((await setup(fresh.setupToken)).status).toBe(200);
    expect((await setup(fresh.setupToken)).status).toBe(409);
    await fresh.stop();
  });
});

describe("changes from elsewhere are refused", () => {
  test.each([
    ["without the token of the page", { "x-csrf-token": "" }],
    ["with a wrong token", { "x-csrf-token": "x".repeat(43) }],
    ["from another origin", { Origin: "https://evil.example" }],
    ["from an unnamed origin", { Origin: "null" }],
    ["from a page of another site", { "Sec-Fetch-Site": "cross-site" }],
  ])("%s", async (_, headers) => {
    expect((await admin("POST", "/projects", { name: "Hijacked" }, headers)).status).toBe(403);
    expect(server.db.get("SELECT 1 FROM project WHERE name = 'Hijacked'")).toBeUndefined();
  });

  test("a login from another site is refused as well", async () => {
    const response = await fetch(`${server.url}/api/web/login`, { method: "POST", headers: { Origin: "https://evil.example" }, body: JSON.stringify({ email: "member@example.com", password: PASSWORD }) });
    expect(response.status).toBe(403);
  });
});

describe("who may see what", () => {
  test("members see their projects only", async () => {
    await send(other, failure("hidden"));
    await server.settled();
    const { id } = server.db.get<{ id: number }>("SELECT id FROM issue WHERE project_id = ?", other.id)!;
    expect((await member<{ projects: { slug: string }[] }>("GET", "/projects")).body.projects.map((item) => item.slug)).toEqual(["shop"]);
    for (const path of [`/projects/${other.slug}`, `/projects/${other.slug}/issues`, `/projects/${other.slug}/releases`, `/issues/${id}`, `/issues/${id}/events`, `/issues/${id}/events/latest`]) {
      expect((await member("GET", path)).status, path).toBe(404);
      expect((await admin("GET", path)).status, path).toBe(200);
    }
    expect((await member("POST", "/issues/status", { issues: [id], status: "resolved" })).status).toBe(404);
    expect((await member("POST", "/issues/delete", { issues: [id] })).status).toBe(404);
    expect((await fetch(`${server.url}/api/live?project=${other.slug}`)).status).toBe(401);
  });

  test("only administrators change projects and people", async () => {
    for (const [method, path] of [["POST", "/projects"], ["PATCH", "/projects/shop"], ["DELETE", "/projects/shop"], ["POST", "/projects/shop/keys"], ["POST", "/projects/shop/channels"], ["POST", "/projects/shop/upload-tokens"], ["GET", "/people"], ["POST", "/people"]] as const) {
      expect((await member(method, path, method === "GET" || method === "DELETE" ? undefined : {})).status, `${method} ${path}`).toBe(403);
    }
    expect((await fetch(`${server.url}/api/web/projects`)).status).toBe(401);
  });
});

describe("issues", () => {
  test("can be resolved, assigned, merged and deleted", async () => {
    for (const fn of ["one", "two", "three"]) await send(project, failure(fn, "x", { release: "1.0.0" }));
    const issues = await list("is:open");
    expect(issues).toHaveLength(3);
    const [a, b, c] = issues.map((issue) => issue.id);

    expect((await member("POST", "/issues/status", { issues: [a], status: "resolved", inNextRelease: true })).status).toBe(200);
    await send(project, failure(issues[0]!.place.split(" ")[0]!, "x", { release: "1.0.0" }));
    let details = (await list("is:resolved"))[0]!;
    expect(details.events).toBe(2);
    await send(project, failure(issues[0]!.place.split(" ")[0]!, "x", { release: "1.0.1" }));
    details = (await list("is:regressed"))[0]!;
    expect(details).toMatchObject({ id: a, regressed: true });

    const me = server.db.get<{ id: number }>("SELECT id FROM user WHERE email = 'member@example.com'")!.id;
    expect((await member("POST", "/issues/assignee", { issues: [b], assignee: me })).status).toBe(200);
    expect((await list("assigned:me")).map((issue) => issue.id)).toEqual([b]);
    expect((await member("POST", "/issues/assignee", { issues: [b], assignee: 999 })).status).toBe(400);

    expect((await member("POST", "/issues/merge", { issues: [b, c] })).status).toBe(200);
    const merged = (await member<IssueDetails>("GET", `/issues/${b}`)).body;
    expect(merged.groups).toHaveLength(2);
    expect(merged.activity.map((item) => item.kind)).toEqual(["merged", "assigned"]);
    expect((await member("GET", `/issues/${c}`)).status).toBe(404);
    const separated = (await member<{ issue: number }>("POST", `/issues/${b}/groups/${merged.groups[0]!.id}/separate`, {})).body.issue;
    expect((await member<IssueDetails>("GET", `/issues/${separated}`)).body.events).toBe(1);

    expect((await member("POST", "/issues/delete", { issues: [a, b, separated] })).status).toBe(200);
    expect(await list()).toEqual([]);
    expect((await member("POST", "/issues/status", { issues: [], status: "open" })).status).toBe(400);
    expect((await member("POST", "/issues/status", { issues: [a], status: "gone" })).status).toBe(400);
  });

  test("lead from event to event", async () => {
    for (let i = 0; i < 4; i++) await send(project, failure("walk", `number ${i}`));
    const [issue] = await list("walk");
    const seen: string[] = [];
    let next: number | string | null = "latest";
    while (next !== null) {
      const { body }: { body: EventDetails } = await member<EventDetails>("GET", `/issues/${issue!.id}/events/${next}`);
      seen.push(body.event.exceptions[0]!.value);
      expect(body.grouping).toMatchObject({ method: "stack", parts: [{ used: ["walk in shop.js"], frames: ["used"] }] });
      next = body.older;
    }
    expect(seen).toEqual(["number 3", "number 2", "number 1", "number 0"]);
    expect((await member<{ events: EventRow[] }>("GET", `/issues/${issue!.id}/events`)).body.events.map((event) => event.detail)).toEqual(seen);
    expect((await member<EventDetails>("GET", `/issues/${issue!.id}/events/oldest`)).body.newer).not.toBeNull();
    expect((await member("GET", `/issues/${issue!.id}/events/999999`)).status).toBe(404);
  });
});

test("an open page hears about new events", async () => {
  const cookie = (await fetch(`${server.url}/api/web/login`, { method: "POST", body: JSON.stringify({ email: "member@example.com", password: PASSWORD }) })).headers.getSetCookie()[0]!.split(";")[0]!;
  const response = await fetch(`${server.url}/api/live?project=shop`, { headers: { cookie } });
  const reader = response.body!.getReader();
  await reader.read();
  await send(project, failure("live"));
  const { value } = await reader.read();
  expect(Buffer.from(value!).toString()).toBe("data: changed\n\n");
  await reader.cancel();
});

test("settings are checked and applied to the next event", async () => {
  expect((await admin("PATCH", "/projects/shop", { settings: { retentionDays: 0 } })).status).toBe(400);
  expect((await admin("PATCH", "/projects/shop", { settings: { removeFields: ["iban", 7] } })).status).toBe(400);
  expect((await admin("PATCH", "/projects/shop", { settings: { removeFields: ["iban"], storeIp: true, retentionDays: 30 } })).status).toBe(200);
  await send(project, failure("custom", "x", { extra: { customerIban: "CH93 0076 2011 6238 5295 7" }, user: { ip_address: "{{auto}}" } }));
  const [issue] = await list("custom");
  const { event } = (await member<EventDetails>("GET", `/issues/${issue!.id}/events/latest`)).body;
  expect(event.extra).toEqual({ customerIban: "[removed]" });
  expect(event.user).toEqual({ ip: "127.0.0.1" });
});

test("webhooks to internal addresses are refused when they are entered", async () => {
  const answer = await admin("POST", "/projects/shop/channels", { kind: "webhook", target: "http://169.254.169.254/" });
  expect(answer).toMatchObject({ status: 400, body: { error: "169.254.169.254 is an internal address" } });
  expect((await admin("POST", "/projects/shop/channels", { kind: "email", target: "a@b.example\nBcc: c" })).status).toBe(400);
});

test("a deleted project is gone", async () => {
  const gone = server.addProject("Gone");
  await send(gone, failure("x"));
  await server.settled();
  expect((await admin("DELETE", "/projects/gone")).status).toBe(200);
  expect(server.db.get("SELECT count(*) AS n FROM event WHERE project_id = ?", gone.id)).toMatchObject({ n: 0 });
  expect((await fetch(`${server.url}/api/${gone.id}/envelope/?sentry_key=${gone.key}`, { method: "POST", body: envelope(failure("x")) })).status).toBe(403);
});

test("damaged requests get an answer", async () => {
  expect((await member("GET", "/projects/%E0%A4%A")).status).toBe(400);
  expect((await member("GET", "/nothing")).status).toBe(404);
  expect((await member("PUT", "/projects")).status).toBe(405);
  expect((await fetch(`${server.url}/api/web/login`, { method: "POST", body: "nope" })).status).toBe(400);
  expect((await fetch(`${server.url}/api/builds`, { method: "POST", body: "{}" })).status).toBe(401);
});
