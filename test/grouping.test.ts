import { describe, expect, test } from "vitest";
import { readCases } from "../eval/cases.ts";
import { score } from "../eval/run.ts";
import { groupEvent } from "../src/grouping/fingerprint.ts";
import { cleanFile, cleanFunction, withoutRepeats } from "../src/grouping/frames.ts";
import { parameterize } from "../src/grouping/parameterize.ts";
import { Scrubber } from "../src/privacy/scrub.ts";
import { readEvent } from "../src/protocol/event.ts";

const read = (raw: Record<string, unknown>) => readEvent(raw, { receivedAt: 0 }, new Scrubber());

// These numbers may only go up. `npm run eval` shows the mistakes behind them.
test.each([
  ["cases.txt", 0.93, 0.95],
  ["unseen.txt", 0.89, 0.95],
])("the labelled events in %s", (file, precision, recall) => {
  const result = score(readCases(file), (event) => groupEvent(event).hash);
  expect(result.precision).toBeGreaterThanOrEqual(precision);
  expect(result.recall).toBeGreaterThanOrEqual(recall);
});

test.each([
  ["Order 10442 failed after 31.5 ms", "Order <number> failed after <number>"],
  ["no user ann@example.com", "no user <email>"],
  ["GET https://shop.example/a?b=1 failed", "GET <url> failed"],
  ["lost 203.0.113.9:443 and 2001:db8::1", "lost <ip> and <ip>"],
  ["since 2026-12-01T10:00:00.123Z", "since <date>"],
  ["job 7f9c24e5-2f5b-4bb6-9a0b-1c2d3e4f5a6b", "job <uuid>"],
  ["cannot open /var/lib/shop/a.db", "cannot open <path>"],
  ["user 'ann' unknown", "user <text> unknown"],
  ["Unknown column 'price'", "Unknown column 'price'"],
  ["failed with status 503", "failed with status 503"],
  ["session ord_8Fk2Lq9 gone", "session <id> gone"],
  ["\n first line\nsecond line", "first line"],
  ["utf8 and base64 are fine", "utf8 and base64 are fine"],
])("parameterizes %j", (message, expected) => expect(parameterize(message)).toBe(expected));

test("parameterizing hostile text is fast", () => {
  for (const shape of ["a@", "1.", "'", "/a", "1:", "a-1", "0x", "http://", "status ", "1e"]) {
    const started = performance.now();
    parameterize(shape.repeat(100_000));
    expect(performance.now() - started, shape).toBeLessThan(200);
  }
});

test.each([
  ["async Object.total", "total"],
  ["Basket.total [as sum]", "Basket.total"],
  ["new Basket", "Basket"],
  ["Server.?", undefined],
  ["HTMLButtonElement.<anonymous>", undefined],
  ["<lambda>", undefined],
  ["shop.Prices.lambda$load$3", "shop.Prices.load"],
  ["cart.Merge.func1.2", "cart.Merge"],
  ["Sync.<Run>d__4.MoveNext", "Sync.Run"],
  ["total$1", "total"],
])("cleans the function %s", (name, expected) => expect(cleanFunction(name)).toBe(expected));

test.each([
  ["https://shop.example/assets/index-BdF3x9aZ.js?v=2", "assets/index-*.js"],
  ["webpack://shop/./src/basket.ts", "src/basket.ts"],
  ["webpack-internal:///(rsc)/./src/basket.ts", "src/basket.ts"],
  ["/venv/lib/python3.12/site-packages/flask/app.py", "flask/app.py"],
  ["C:\\shop\\src\\Tax.cs", "/shop/src/Tax.cs"],
  ["/srv/releases/20261130121500/src/Tax.php", "/srv/releases/*/src/Tax.php"],
  ["src/components/ShoppingBasket.tsx", "src/components/ShoppingBasket.tsx"],
])("cleans the file %s", (file, expected) => expect(cleanFile(file)).toBe(expected));

describe("recursion", () => {
  const collapse = (text: string) => withoutRepeats([...text]).map((index) => text[index]).join("");

  test("keeps one round of a circle, wherever the stack was cut", () => {
    expect(collapse("xaaaaaa")).toBe("xa");
    expect(collapse("xabababab")).toBe(collapse("xababababab"));
    expect(collapse("bababa")).toBe(collapse("ababab"));
    expect(collapse("cabcabcab")).toBe("abc");
  });

  test("leaves ordinary stacks alone", () => {
    expect(collapse("abcabd")).toBe("abcabd");
    expect(collapse("aab")).toBe("aab");
  });
});

describe("the explanation", () => {
  const event = read({
    exception: {
      values: [{
        type: "Error",
        value: "no",
        stacktrace: {
          frames: [
            { function: "handle", filename: "/app/node_modules/express/lib/router.js", in_app: false },
            { function: "checkout", filename: "/app/src/checkout.js", in_app: true },
            { function: "claim", filename: "/app/src/basket.js", in_app: true },
            { function: "invariant", filename: "/app/src/invariant.js", in_app: true },
          ],
        },
      }],
    },
  });

  test("says for every frame whether it counted, and why not", () => {
    expect(groupEvent(event).parts).toEqual([
      { title: "Error", used: ["claim in /app/src/basket.js"], frames: ["library", "beyond", "used", "raises"] },
    ]);
  });

  test("covers fingerprints from the program", () => {
    const custom = groupEvent({ ...event, fingerprint: ["{{ default }}", "tenant-a"] });
    expect(custom.method).toBe("custom");
    expect(custom.parts[0]?.used).toEqual(["the automatic grouping", "tenant-a"]);
    expect(custom.hash).not.toBe(groupEvent(event).hash);
    expect(groupEvent({ ...event, fingerprint: ["{{ default }}"] })).toEqual(groupEvent(event));
  });
});

test("there is always a group", () => {
  expect(groupEvent(read({})).method).toBe("type");
  expect(groupEvent(read({ exception: [{}] })).hash).toMatch(/^[0-9a-f]{32}$/);
});
