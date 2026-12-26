/** The web app in Chromium, with a real server behind it. Needs `npm run build` first. */
import { expect, test as base, type Page } from "@playwright/test";
import { envelope, failure, PASSWORD, testServer, type TestServer } from "../test/server.ts";

const test = base.extend<object, { server: TestServer }>({
  server: [
    async ({}, use) => {
      const server = await testServer();
      await server.addPerson("ann@example.com", { admin: true });
      await use(server);
      await server.stop();
    },
    { scope: "worker" },
  ],
});

async function login(page: Page, server: TestServer, path = "/"): Promise<void> {
  await page.goto(server.url + path);
  await page.getByLabel("Email address").fill("ann@example.com");
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Log in" }).click();
  await expect(page.getByRole("banner")).toBeVisible();
}

async function send(server: TestServer, project: { id: number; key: string }, ...events: Record<string, unknown>[]): Promise<void> {
  for (const event of events) {
    const response = await fetch(`${server.url}/api/${project.id}/envelope/?sentry_key=${project.key}`, { method: "POST", body: envelope(event) });
    expect(response.status).toBe(200);
  }
  await server.settled();
}

test("the first account, the first project and the first event", async ({ page }) => {
  const server = await testServer();
  await page.goto(server.url);
  await expect(page.getByText("Open the link that it printed")).toBeVisible();
  await page.goto(`${server.url}/setup#${server.setupToken}`);
  await page.reload();
  await page.getByLabel("Your name").fill("Ann");
  await page.getByLabel("Email address").fill("ann@example.com");
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Create account" }).click();
  await expect(page.getByRole("heading", { name: "Projects" })).toBeVisible();
  await page.getByLabel("Name").fill("My shop");
  await page.getByRole("button", { name: "Add project" }).click();
  await expect(page.getByRole("heading", { name: "Connect an app" })).toBeVisible();

  await page.getByRole("link", { name: "Issues" }).click();
  await expect(page.getByText("To send the first event")).toBeVisible();
  const { key } = server.db.get<{ key: string }>("SELECT key FROM project_key")!;
  // Nobody touches the page. The event has to show up by itself.
  await send(server, { id: 1, key }, failure("first", "hello"));
  await expect(page.getByRole("link", { name: "Error hello" })).toBeVisible();
  await server.stop();
});

test("the keyboard is enough", async ({ page, server }) => {
  const project = server.addProject("Keys");
  await send(server, project, failure("alpha", "one", { release: "1.0" }), failure("beta", "two"), failure("beta", "three"), failure("gamma", "four"));
  await login(page, server, "/keys");
  const row = (text: string) => page.getByRole("listitem").filter({ hasText: text });
  await expect(row("gamma")).toBeVisible();

  await page.keyboard.press("j");
  await page.keyboard.press("j");
  await expect(row("beta")).toHaveAttribute("aria-current", "true");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("heading", { level: 1, name: "Error" })).toBeVisible();
  await expect(page.locator(".issue-title .detail")).toHaveText("three");
  await expect(page.locator(".event-nav time")).toBeVisible();
  await page.keyboard.press("p");
  await expect(page).toHaveURL(/event=2/);
  await page.keyboard.press("n");
  await expect(page).toHaveURL(/event=3/);
  await page.keyboard.press("e");
  await expect(page.getByText("Resolved for releases after 1.0.")).toBeVisible();
  await page.keyboard.press("u");
  await expect(row("gamma")).toBeVisible();
  await expect(row("beta")).toHaveCount(0);

  await page.keyboard.press("/");
  await page.keyboard.type("is:resolved");
  await page.keyboard.press("Enter");
  await expect(row("beta")).toBeVisible();
  await page.keyboard.press("?");
  await expect(page.getByRole("dialog")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
});

test("issues are merged, explained and taken apart", async ({ page, server }) => {
  const project = server.addProject("Bakery");
  await send(server, project, failure("alpha", "one"), failure("beta", "two"), failure("beta", "other"));
  await login(page, server, "/bakery");
  await page.getByRole("checkbox").nth(0).check();
  await page.getByRole("checkbox").nth(1).check();
  await page.getByRole("button", { name: "Merge" }).click();
  await expect(page.getByRole("status").filter({ hasText: "2 issues merged into one" })).toBeVisible();
  await expect(page.locator(".row")).toHaveCount(1);

  await page.locator(".row .name").click();
  await page.getByRole("link", { name: "Grouping" }).click();
  await expect(page.getByText("This issue has 2 groups, because someone merged issues.")).toBeVisible();
  await expect(page.locator(".decision tr.used")).toContainText("beta");
  await page.getByRole("button", { name: "Split by message into 2" }).click();
  await expect(page.getByRole("status").filter({ hasText: "Split into 2 issues" })).toBeVisible();
  await page.getByRole("button", { name: "Make this an issue of its own" }).first().click();
  await page.keyboard.press("u");
  await expect(page.locator(".row")).toHaveCount(3);
});

test("new issues wait until someone wants to see them", async ({ page, server }) => {
  const project = server.addProject("Calm");
  await send(server, project, failure("alpha"), failure("beta"));
  await login(page, server, "/calm");
  await expect(page.locator(".row")).toHaveCount(2);
  const order = await page.locator(".row .place").allTextContents();
  await send(server, project, failure("alpha"), failure("fresh", "surprise"));
  await expect(page.getByRole("button", { name: /New in this list Error: surprise/ })).toBeVisible();
  await expect(page.locator(".row").filter({ hasText: "alpha" }).locator(".figure").first()).toHaveText("2 events");
  expect(await page.locator(".row .place").allTextContents()).toEqual(order);
  await page.keyboard.press(".");
  await expect(page.locator(".row").first()).toContainText("surprise");
});

test("nothing in an event can run, load or lead anywhere", async ({ page, server }) => {
  const project = server.addProject("Hostile");
  const tag = `"'><img src=x onerror="window.pwned=1"><script>window.pwned=1</script><svg onload=window.pwned=1>`;
  const link = "javascript:window.pwned=1//https://evil.example/a.js";
  const frame = { filename: link, abs_path: link, function: tag, module: tag, lineno: 1, colno: 300, in_app: true, context_line: tag, pre_context: [tag], post_context: [tag], vars: { [tag]: tag, deep: { [tag]: [tag, { [tag]: tag }], more: "x".repeat(90) } } };
  await send(server, project, {
    platform: tag, release: tag, environment: tag, transaction: tag, server_name: tag, logger: tag, level: tag, dist: tag,
    tags: { [tag.slice(0, 60)]: tag, url: link }, user: { id: tag, email: tag, username: link }, extra: { [tag]: tag, __proto__: { polluted: 1 }, constructor: tag },
    contexts: { [tag]: { [tag]: tag }, browser: { name: tag, version: tag } }, sdk: { name: tag, version: tag }, fingerprint: ["{{ default }}", tag],
    request: { url: link, method: tag, query_string: tag, headers: { [tag]: tag, Referer: link }, data: tag },
    breadcrumbs: [{ category: tag, message: tag, level: tag, type: tag, data: { [tag]: link, url: link } }],
    message: tag,
    exception: { values: [{ type: tag, value: tag, stacktrace: { frames: [frame, { ...frame, function: "second" }] } }, { type: "Outer", value: link, stacktrace: { frames: [frame] } }] },
  }, { message: tag });

  const elsewhere: string[] = [];
  page.on("request", (request) => !request.url().startsWith(server.url) && elsewhere.push(request.url()));
  page.on("dialog", (dialog) => void dialog.dismiss().then(() => elsewhere.push("dialog")));
  await login(page, server, "/hostile");
  await expect(page.locator(".row")).toHaveCount(2);
  const ids = server.db.all<{ id: number }>("SELECT id FROM issue WHERE project_id = ?", project.id).map((row) => row.id);
  const pages = ["/hostile", "/hostile/releases", "/hostile/settings", ...ids.flatMap((id) => ["", "?tab=events", "?tab=grouping", "?tab=history"].map((tab) => `/hostile/issues/${id}${tab}`))];
  for (const path of pages) {
    await page.goto(server.url + path);
    await expect(page.locator("main h1")).toBeVisible();
    await page.waitForTimeout(150);
    await page.evaluate(() => document.querySelectorAll("details").forEach((details) => (details.open = true)));
    const found = await page.evaluate(() => ({
      pwned: "pwned" in window,
      polluted: "polluted" in {},
      foreign: document.querySelectorAll("img, iframe, object, embed, main script, main style").length,
      links: [...document.querySelectorAll("a")].map((a) => a.getAttribute("href")).filter((href) => !/^[/#]/.test(href ?? "") || href?.startsWith("//")),
    }));
    expect(found, path).toEqual({ pwned: false, polluted: false, foreign: 0, links: [] });
  }
  expect(elsewhere).toEqual([]);
});

test("the browser would refuse a script even if one got into the page", async ({ page, server }) => {
  await login(page, server);
  const result = await page.evaluate(async () => {
    const refused: string[] = [];
    document.addEventListener("securitypolicyviolation", (event) => refused.push(event.effectiveDirective));
    try {
      document.body.insertAdjacentHTML("beforeend", "<img src=x onerror=window.pwned=1>");
    } catch {
      refused.push("html");
    }
    try {
      document.body.setAttribute("onclick", "window.pwned=1");
      document.body.click();
    } catch {
      refused.push("handler");
    }
    await fetch("https://evil.example/").catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 100));
    return { refused, pwned: "pwned" in window };
  });
  expect(result.pwned).toBe(false);
  expect(result.refused).toEqual(expect.arrayContaining(["html", "handler", "connect-src"]));
});

test("everything fits on a phone", async ({ browser, server }) => {
  const project = server.addProject("Phone");
  const long = "averyveryverylongnamewithoutanyspaces".repeat(6);
  await send(server, project, failure(long, long, { release: `shop@${long}`, request: { url: `https://shop.example/${long}`, headers: { "X-Long": long } }, tags: { long }, user: { email: `${long.slice(0, 120)}@example.com` }, breadcrumbs: [{ message: long, category: long }] }), failure("short"));
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  await login(page, server, "/phone");
  const { id } = server.db.get<{ id: number }>("SELECT min(id) AS id FROM issue WHERE project_id = ?", project.id)!;
  for (const path of ["/", "/phone", "/phone/releases", "/phone/settings", "/people", `/phone/issues/${id}`, `/phone/issues/${id}?tab=events`, `/phone/issues/${id}?tab=grouping`, `/phone/issues/${id}?tab=history`]) {
    await page.goto(server.url + path);
    await expect(page.locator("main h1")).toBeVisible();
    await page.waitForTimeout(200);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth), path).toBeLessThanOrEqual(0);
  }
  await page.close();
});

test("a session that ends leads back to the login", async ({ page, server }) => {
  await login(page, server);
  server.db.run("DELETE FROM session");
  await page.getByLabel("Name").fill("Too late");
  await page.getByRole("button", { name: "Add project" }).click();
  await expect(page.getByRole("heading", { name: "Log in" })).toBeVisible();
});
