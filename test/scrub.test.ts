import { describe, expect, test } from "vitest";
import { isCardNumber, Scrubber } from "../src/privacy/scrub.ts";
import { readEvent } from "../src/protocol/event.ts";

const scrubber = new Scrubber();
const token = `ghp_${"a1B2".repeat(9)}`;

describe("text", () => {
  test.each([
    ["password=tiger&next=/", "password=[removed]&next=/"],
    ['{"password": "tiger lily", "a": 1}', '{"password": [removed], "a": 1}'],
    ["{'api_key': 'abc', 'name': 'Ann'}", "{'api_key': [removed], 'name': 'Ann'}"],
    ["login failed, password: tiger", "login failed, password: [removed]"],
    ["GET /cb?access_token=abc123&state=ok", "GET /cb?access_token=[removed]&state=ok"],
    ["Authorization: Bearer abcdefgh123", "Authorization: Bearer [removed]"],
    ["sent Bearer abcdefgh123 upstream", "sent Bearer [removed] upstream"],
    ["postgres://shop:p@ss@db.internal:5432/x", "postgres://[removed]@db.internal:5432/x"],
    [`push with ${token} failed`, "push with [removed] failed"],
    ["jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abc-_1 expired", "jwt [removed] expired"],
    ["card 4242 4242 4242 4242 declined", "card [removed] declined"],
    ["card 4242-4242-4242-4242 declined", "card [removed] declined"],
    ["-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----!", "[removed]!"],
    ["-----BEGIN PRIVATE KEY-----\nabc cut off", "[removed]"],
    ["<Request 'http://localhost/a?token=x9&b=1' [GET]>", "<Request 'http://localhost/a?token=[removed]&b=1' [GET]>"],
    ['{"body": "{\\"password\\": \\"tiger lily\\", \\"a\\": 1}"}', '{"body": "{\\"password\\": [removed], \\"a\\": 1}"}'],
    ['{"password": "tiger lily that was cut', '{"password": [removed]'],
    ["next=/a?b=secret=x;c", "next=/a?b=secret=[removed];c"],
  ])("removes the secret from %j", (text, expected) => {
    expect(scrubber.text(text)).toBe(expected);
  });

  test.each([
    "Unexpected token: u in JSON at position 0",
    "Invalid token: unexpected end of input",
    "basic authentication required",
    "order 4242424242424241 not found",
    "at 1798240270955 the author changed 3 items",
    "https://shop.example/a:b@c",
    "x == y, a => b",
  ])("leaves %j alone", (text) => {
    expect(scrubber.text(text)).toBe(text);
  });

  test("in source code, only literals are secrets", () => {
    expect(scrubber.text("const token = readToken(request);", "code")).toBe("const token = readToken(request);");
    expect(scrubber.text("if (token === other) {", "code")).toBe("if (token === other) {");
    expect(scrubber.text('connect({ password: "tiger" })', "code")).toBe("connect({ password: [removed] })");
  });

  test("hostile text takes no longer than its length suggests", () => {
    const shapes = ['pwd="', "pwd='\\", 'pwd=\\"', 'pwd=\\\\"\\\'', "pwd=", 'a="', "a='\\", "://a:", "eyJ", "4 ", "4-4", "bearer ", "a.", "-----BEGIN PRIVATE KEY-----", "'a':", "password", "=>", "{{{{"];
    for (const shape of shapes) {
      const started = performance.now();
      scrubber.text(shape.repeat(Math.ceil(200_000 / shape.length)));
      expect(performance.now() - started, shape).toBeLessThan(1500);
    }
  });
});

test("card numbers have a check digit", () => {
  expect(isCardNumber("4242 4242 4242 4242")).toBe(true);
  expect(isCardNumber("378282246310005")).toBe(true);
  expect(isCardNumber("4242424242424241")).toBe(false);
  expect(isCardNumber("42")).toBe(false);
});

describe("field names", () => {
  test.each(["password", "userPassword", "X-Api-Key", "refresh_token", "Set-Cookie", "sessionId", "stripeSecret", "cvv", "AUTHORIZATION", "db.passwd"])(
    "%s is sensitive", (name) => expect(scrubber.isSensitive(name)).toBe(true));
  test.each(["author", "tokenizer", "compass", "auth_method", "opinion", "passengers", "session_duration", "company"])(
    "%s is not", (name) => expect(scrubber.isSensitive(name)).toBe(false));

  test("numbers are kept only where they count something", () => {
    expect(scrubber.hide("max_tokens", 4096)).toBe(4096);
    expect(scrubber.hide("tokenCount", 12)).toBe(12);
    expect(scrubber.hide("token", 493_021)).toBe("[removed]");
    expect(scrubber.hide("pin", 1234)).toBe("[removed]");
  });

  test.each(["ip", "clientIp", "user.ip_address", "X-Forwarded-For", "REMOTE_ADDR"])("%s holds an address", (name) => expect(scrubber.isUnwantedAddress(name)).toBe(true));
  test.each(["tip", "zip", "recipe", "shipping_address", "email_address"])("%s does not", (name) => expect(scrubber.isUnwantedAddress(name)).toBe(false));

  test("can be added and excepted", () => {
    const custom = new Scrubber({ removeFields: ["IBAN", "birth_date"], keepFields: ["csrf_enabled"], storeIp: false });
    expect(custom.isSensitive("customerIban")).toBe(true);
    expect(custom.isSensitive("birthDate")).toBe(true);
    expect(custom.isSensitive("csrf-enabled")).toBe(false);
    expect(scrubber.isSensitive("customerIban")).toBe(false);
  });
});

// The secret is put into every place of an event that can hold one.
test("no part of an event keeps a secret", () => {
  const secret = "hunter2horse";
  const raw = {
    message: `password=${secret}`,
    logentry: { message: "login of %s with %s", params: ["ann", `password=${secret}`] },
    transaction: `/reset?token=${secret}1`,
    server_name: `redis://u:${secret}@host`,
    tags: { password: secret, note: `secret=${secret}` },
    fingerprint: [`token=${secret}1`],
    user: { id: "7", email: "ann@example.com", ip_address: "203.0.113.9", password: secret },
    extra: { deep: { list: [{ apiKey: secret }, ["Authorization", secret]] }, text: `{"passwd":"${secret}"}` },
    contexts: { app: { client_secret: secret } },
    request: {
      url: `https://shop.example/login?password=${secret}`,
      query_string: [["password", secret], ["page", "2"]],
      headers: { Cookie: `sid=${secret}`, "X-Forwarded-For": "203.0.113.9", Accept: "*/*", Authorization: `Basic ${secret}` },
      cookies: { sid: secret },
      env: { REMOTE_ADDR: "203.0.113.9" },
      data: { user: "ann", password: secret, card: "4242 4242 4242 4242", number: 4242424242424242 },
    },
    breadcrumbs: { values: [{ message: `token=${secret}1`, data: { url: `/x?api_key=${secret}`, session: secret } }] },
    exception: {
      values: [{
        type: "Error",
        value: `bad password: ${secret}`,
        stacktrace: { frames: [{
          filename: "a.py", function: "f", vars: { password: `'${secret}'`, query: `{'pwd': '${secret}'}` },
          context_line: `login(password="${secret}")`, pre_context: [`SECRET = '${secret}'`], post_context: [],
        }] },
      }],
    },
  };
  const event = readEvent(raw, { receivedAt: Date.now(), ip: "203.0.113.9" }, scrubber);
  const text = JSON.stringify(event);
  expect(text).not.toContain(secret);
  expect(text).not.toContain("203.0.113.9");
  expect(text).not.toContain("4242");
  expect(event.user).toEqual({ id: "7", email: "ann@example.com" });
  expect(event.request?.query).toBe("password=[removed]&page=2");
  expect(event.request?.headers).toContainEqual(["Accept", "*/*"]);
});

test("addresses are kept only if the project asks for it", () => {
  const keeping = new Scrubber({ removeFields: [], keepFields: [], storeIp: true });
  const raw = { user: { ip_address: "{{auto}}" }, request: { url: "/", headers: { "X-Real-Ip": "198.51.100.4" } } };
  const event = readEvent(raw, { receivedAt: Date.now(), ip: "203.0.113.9" }, keeping);
  expect(event.user?.ip).toBe("203.0.113.9");
  expect(event.request?.headers).toEqual([["X-Real-Ip", "198.51.100.4"]]);
  expect(readEvent(raw, { receivedAt: Date.now(), ip: "203.0.113.9" }, scrubber).user).toBeUndefined();
});
