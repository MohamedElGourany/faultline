import { createServer, type Server } from "node:http";
import { createServer as createTcpServer, type AddressInfo } from "node:net";
import type { lookup } from "node:dns";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { isPublicAddress, parseTarget, publicLookup } from "../src/alerts/address.ts";
import { queueAlert } from "../src/alerts/outbox.ts";
import { AlertSender } from "../src/alerts/send.ts";
import { Db } from "../src/store/db.ts";
import { createProject } from "../src/store/projects.ts";

const none = new Set<string>();

describe("addresses", () => {
  test.each(["1.1.1.1", "142.250.74.14", "172.15.0.1", "2606:4700:4700::1111"])("%s is public", (address) => expect(isPublicAddress(address)).toBe(true));
  test.each([
    "127.0.0.1", "127.9.9.9", "0.0.0.0", "10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.1.1", "169.254.169.254", "100.64.0.1", "198.18.0.1",
    "224.0.0.1", "255.255.255.255", "::1", "::", "::ffff:127.0.0.1", "::ffff:10.0.0.1", "64:ff9b::7f00:1", "fe80::1", "fe80::1%eth0", "fc00::1", "fd12::1", "2002:7f00:1::", "2001:db8::1", "ff02::1", "localhost", "",
  ])("%j is not", (address) => expect(isPublicAddress(address)).toBe(false));

  test.each([
    "http://127.0.0.1/", "http://127.1/", "http://2130706433/", "http://0x7f.0.0.1/", "http://0177.0.0.1/", "http://[::1]/", "http://[::ffff:7f00:1]/", "http://169.254.169.254/latest/meta-data/",
    "ftp://example.com/", "file:///etc/passwd", "https://user:secret@example.com/", "nonsense",
  ])("%s is refused as a target", (target) => expect(() => parseTarget(target, none)).toThrow());

  test("internal hosts can be allowed by name", () => {
    expect(parseTarget("http://10.0.0.5/hook", new Set(["10.0.0.5"])).host).toBe("10.0.0.5");
    expect(parseTarget("https://hooks.slack.example/x", none).host).toBe("hooks.slack.example");
  });

  test("a name is refused if any of its addresses is internal", async () => {
    const fake = (addresses: string[]) => ((_name: string, _options: unknown, callback: (error: null, found: { address: string; family: number }[]) => void) =>
      callback(null, addresses.map((address) => ({ address, family: 4 })))) as unknown as typeof lookup;
    const ask = (addresses: string[]) => new Promise((resolve) => publicLookup(none, fake(addresses))("rebind.example", { all: true }, (error, found) => resolve(error ? error.message : found)));
    expect(await ask(["1.1.1.1"])).toEqual([{ address: "1.1.1.1", family: 4 }]);
    expect(await ask(["1.1.1.1", "127.0.0.1"])).toBe("rebind.example is an internal address");
    expect(await ask(["169.254.169.254"])).toBe("rebind.example is an internal address");
  });
});

describe("sending", () => {
  let db: Db;
  let hook: Server;
  let received: { path: string; body: { text: string } }[];
  let answers: number[];
  let url: string;
  const allowed = new Set(["127.0.0.1"]);

  beforeEach(async () => {
    db = new Db(":memory:").migrate();
    createProject(db, "Shop");
    db.run("INSERT INTO issue (id, project_id, title, detail, place, level, platform, first_seen, last_seen) VALUES (7, 1, 'a', '', '', 'error', 'js', 0, 0)");
    received = [];
    answers = [];
    hook = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk)).on("end", () => {
        received.push({ path: request.url!, body: JSON.parse(Buffer.concat(chunks).toString()) as { text: string } });
        const status = answers.shift() ?? 200;
        response.writeHead(status, status === 302 ? { Location: "/elsewhere" } : {}).end();
      });
    });
    await new Promise<void>((resolve) => hook.listen(0, "127.0.0.1", resolve));
    url = `http://127.0.0.1:${(hook.address() as AddressInfo).port}/hook`;
  });
  afterEach(() => void hook.close());

  const channel = (target: string, kind = "webhook"): void => {
    db.run("INSERT INTO channel (project_id, kind, target, on_new, on_regression, on_spike, created_at) VALUES (1, ?, ?, 1, 1, 0, 0)", kind, target);
  };
  const queue = (kind: "new" | "regression" | "spike" = "new", key = "1", title = "TypeError"): void =>
    queueAlert(db, 1, 7, kind, key, 1000, { title, detail: "no price", place: "total in basket.ts", reason: "First seen in 1.2." });
  const state = () => db.all<{ state: string; attempts: number; next_at: number; error: string | null }>("SELECT state, attempts, next_at, error FROM delivery ORDER BY id");

  test("writes one message per reason and channel, in the format of Slack", async () => {
    channel(url);
    queue();
    queue();
    queue("spike");
    await new AlertSender(db, { publicUrl: "https://errors.example", allowedHosts: allowed }).run(1000);
    expect(received).toEqual([{ path: "/hook", body: { text: "*New issue* in Shop: <https://errors.example/shop/issues/7|TypeError: no price>\ntotal in basket.ts\nFirst seen in 1.2." } }]);
    expect(state()).toMatchObject([{ state: "sent", attempts: 1 }]);
  });

  test("text from an event cannot mention people or add links", async () => {
    channel(url);
    queue("new", "1", "<!channel> <https://evil.example|click> *now*");
    await new AlertSender(db, { publicUrl: "https://errors.example", allowedHosts: allowed }).run(1000);
    expect(received[0]!.body.text).not.toMatch(/<!channel>|<https:\/\/evil|[^\u200b]\*now/);
  });

  test("tries again later, with longer pauses, until it works", async () => {
    channel(url);
    queue();
    answers = [500, 503, 429];
    const sender = new AlertSender(db, { publicUrl: "https://errors.example", allowedHosts: allowed });
    let now = 1000;
    const pauses: number[] = [];
    for (let i = 0; i < 4; i++) {
      await sender.run(now);
      // Too early: nothing may happen.
      await sender.run(now);
      const row = state()[0]!;
      if (row.state === "waiting") pauses.push(row.next_at - now);
      now = Math.max(now, row.next_at);
    }
    expect(pauses).toEqual([60_000, 300_000, 1_800_000]);
    expect(received).toHaveLength(4);
    expect(state()).toMatchObject([{ state: "sent", attempts: 4, error: null }]);
  });

  test("gives up on answers that will not change, and does not follow redirects", async () => {
    channel(url);
    for (const status of [404, 302]) {
      queue("regression", String(status));
      answers = [status];
      await new AlertSender(db, { publicUrl: "https://errors.example", allowedHosts: allowed }).run(1000);
    }
    expect(state()).toMatchObject([{ state: "failed", error: "the webhook answered with 404" }, { state: "failed", error: "the webhook answered with 302" }]);
    expect(received.map((item) => item.path)).toEqual(["/hook", "/hook"]);
  });

  test("never connects to an internal address, also not through a name", async () => {
    channel(url);
    channel(url.replace("127.0.0.1", "localhost"));
    queue();
    await new AlertSender(db, { publicUrl: "https://errors.example", allowedHosts: none }).run(1000);
    expect(received).toEqual([]);
    expect(state()).toMatchObject([{ state: "failed", error: "127.0.0.1 is an internal address" }, { state: "failed", error: "localhost is an internal address" }]);
  });

  test("a webhook that never answers does not block the others", async () => {
    const silent = createTcpServer(() => undefined);
    await new Promise<void>((resolve) => silent.listen(0, "127.0.0.1", resolve));
    channel(`http://127.0.0.1:${(silent.address() as AddressInfo).port}/`);
    channel(url);
    queue();
    await new AlertSender(db, { publicUrl: "https://errors.example", allowedHosts: allowed, timeout: 300 }).run(1000);
    expect(state()).toMatchObject([{ state: "waiting", error: "the webhook did not answer in time" }, { state: "sent" }]);
    silent.close();
  });

  test("sends mail, and a title cannot add headers", async () => {
    const mails: string[] = [];
    const smtp = createTcpServer((socket) => {
      let data = false;
      let text = "";
      socket.write("220 test\r\n");
      socket.on("data", (chunk) => {
        for (const line of chunk.toString().split("\r\n").slice(0, -1)) {
          if (data) {
            if (line === ".") {
              data = false;
              mails.push(text);
              socket.write("250 ok\r\n");
            } else text += `${line}\n`;
          } else if (line === "DATA") {
            data = true;
            socket.write("354 go\r\n");
          } else if (line === "QUIT") socket.end("221 bye\r\n");
          else socket.write("250 ok\r\n");
        }
      });
    });
    await new Promise<void>((resolve) => smtp.listen(0, "127.0.0.1", resolve));
    channel("team@example.com", "email");
    queue("new", "1", "Oops\r\nBcc: everyone@example.com");
    const sender = new AlertSender(db, { publicUrl: "https://errors.example", allowedHosts: none, smtpUrl: `smtp://127.0.0.1:${(smtp.address() as AddressInfo).port}`, mailFrom: "faultline@example.com" });
    await sender.run(1000);
    smtp.close();
    expect(state()).toMatchObject([{ state: "sent", error: null }]);
    const [head] = mails[0]!.split("\n\n");
    expect(head).toMatch(/^To: team@example.com$/m);
    expect(head).toMatch(/^Subject: \[Shop\] New issue: Oops Bcc: everyone@example.com$/m);
    expect(head).not.toMatch(/^Bcc:/m);
    expect(mails[0]).toContain("https://errors.example/shop/issues/7");
  });

  test("says what is missing if there is no mail server", async () => {
    channel("team@example.com", "email");
    queue();
    await new AlertSender(db, { publicUrl: "https://errors.example", allowedHosts: none }).run(1000);
    expect(state()).toMatchObject([{ state: "failed", error: expect.stringContaining("FAULTLINE_SMTP_URL") as string }]);
  });
});
