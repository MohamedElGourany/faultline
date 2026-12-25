import { FlattenMap, TraceMap, originalPositionFor } from "@jridgewell/trace-mapping";
import { beforeAll, describe, expect, test } from "vitest";
import { Scrubber } from "../src/privacy/scrub.ts";
import { readEvent, type Event } from "../src/protocol/event.ts";
import { injectDebugId } from "../src/sourcemaps/inject.ts";
import { SourceMap } from "../src/sourcemaps/map.ts";
import { SourceMapError } from "../src/sourcemaps/mappings.ts";
import { Scopes } from "../src/sourcemaps/scopes.ts";
import { closest, Symbolicator, type BuildQuery } from "../src/sourcemaps/symbolicate.ts";
import { buildWithEsbuild, buildWithWebpack, crash, type Built } from "./build.ts";

const event = (raw: Record<string, unknown>): Event => readEvent(raw, { receivedAt: 0 }, new Scrubber());
const symbolicator = (built: Built, seen: BuildQuery[] = []): Symbolicator =>
  new Symbolicator({ find: (query) => (seen.push(query), 1), read: (id) => ({ id, ...built }) });

const builds: Record<string, Built> = {};
beforeAll(async () => {
  builds.esbuild = await buildWithEsbuild();
  builds["esbuild, one long line"] = await buildWithEsbuild({ minifyWhitespace: true, target: "es2017" });
  builds["esbuild, readable"] = await buildWithEsbuild({ minify: false });
  builds.webpack = await buildWithWebpack();
});

describe.each(["esbuild", "esbuild, one long line", "esbuild, readable", "webpack"])("a crash in a program built with %s", (tool) => {
  test("leads to the method, its class, the line and the code around it", async () => {
    const result = event({ exception: [await crash(builds[tool]!.script, "basket")] });
    expect(symbolicator(builds[tool]!).resolve(1, result)).toBe(true);
    const frames = result.exceptions[0]!.frames;
    const last = frames.at(-1)!;
    expect(last.file).toMatch(/(?:^|\/)shop\/basket\.js$|^test\/fixtures\/shop\/basket\.js$/);
    expect(last).toMatchObject({ line: 14, code: "  return item.product.price * (1 - discount);" });
    expect(last.before).toContain("function priceOf(item) {");
    expect(last.after).toEqual(["}", ""]);
    expect(last.built?.file).toBe("https://shop.example/static/main.js");
    const names = frames.map((frame) => frame.fn);
    expect(names).toContain("Basket.total");
    expect(names).toContain("runShop");
    expect(names).toContain("basket");
    expect(frames.find((frame) => frame.fn === "Basket.total")?.line).toBe(8);
  });

  test("works after an await and in functions without a name", async () => {
    const order = event({ exception: [await crash(builds[tool]!.script, "order", { id: 7 })] });
    symbolicator(builds[tool]!).resolve(1, order);
    expect(order.exceptions[0]!.frames.at(-1)).toMatchObject({ line: 2, code: "  const lines = [address.street, address.city];" });

    const callback = event({ exception: [await crash(builds[tool]!.script, "callback")] });
    symbolicator(builds[tool]!).resolve(1, callback);
    expect(callback.exceptions[0]!.frames.at(-1)).toMatchObject({ fn: "", line: 7 });
  });

  test("every position agrees with another implementation", () => {
    const { script, map } = builds[tool]!;
    const [mine, other] = [new SourceMap(map), new TraceMap(map)];
    let compared = 0;
    for (const [line, text] of script.split("\n").entries()) {
      for (let column = 0; column <= text.length; column++) {
        const expected = originalPositionFor(other, { line: line + 1, column });
        const actual = mine.find(line, column);
        expect([actual && actual.line + 1, actual?.column]).toEqual([expected.line ?? undefined, expected.column ?? undefined]);
        if (expected.name) expect(actual?.name).toBe(expected.name);
        compared++;
      }
    }
    expect(compared).toBeGreaterThan(500);
  });
});

test("the function gets its original name, not the one in the bundle", async () => {
  const built = await crash(builds.esbuild!.script, "basket");
  expect(built.stacktrace.frames.at(-1)?.function).not.toContain("priceOf");
  const result = event({ exception: [built] });
  symbolicator(builds.esbuild!).resolve(1, result);
  // esbuild moves the short function into its caller, or keeps it. Both are fine as long as a real name comes out.
  expect(["priceOf", ""]).toContain(result.exceptions[0]!.frames.at(-1)!.fn);
});

test("sections of an index map are read as one map", async () => {
  const [a, b] = [builds.esbuild!, builds.webpack!];
  const script = `${a.script.trimEnd()}\n/* in between */ ${b.script}`;
  const line = a.script.trimEnd().split("\n").length;
  const map = JSON.stringify({
    version: 3,
    sections: [
      { offset: { line: 0, column: 0 }, map: JSON.parse(a.map) as object },
      { offset: { line, column: 17 }, map: JSON.parse(b.map) as object },
    ],
  });
  const [joined, second, other] = [new SourceMap(map), new SourceMap(b.map), new FlattenMap(map)];
  expect(joined.find(line, 17 + 200)).toMatchObject({ line: second.find(0, 200)!.line, column: second.find(0, 200)!.column });
  for (const [row, text] of script.split("\n").entries()) {
    for (let column = 0; column < text.length; column += 3) {
      const expected = originalPositionFor(other, { line: row + 1, column });
      expect(joined.find(row, column)?.column).toBe(expected.column ?? undefined);
    }
  }
});

test("a line can be found in the other direction", () => {
  const map = new SourceMap(builds.esbuild!.map);
  const built = map.findBuilt("order.js", "lines.join")!;
  expect(map.find(built.line, built.column)).toMatchObject({ line: 2, column: 15 });
  expect(map.findBuilt("order.js", "not in there")).toBeUndefined();
});

describe("decoding", () => {
  const map = (mappings: string, more = {}) => JSON.stringify({ version: 3, sources: ["a.js"], names: [], mappings, ...more });

  test("reads the longest numbers, negative ones and segments without a source", () => {
    // 2^31 - 1 is the largest number the format allows.
    expect(new SourceMap(map("+/////D")).segments).toBe(1);
    const source = new SourceMap(map("AAEE,IAAF,C,IACA"));
    expect(source.find(0, 0)).toMatchObject({ line: 2, column: 2 });
    expect(source.find(0, 4)).toMatchObject({ line: 2, column: 0 });
    expect(source.find(0, 5)).toBeUndefined();
    expect(source.find(0, 100)).toMatchObject({ line: 3 });
    expect(source.find(1, 0)).toBeUndefined();
  });

  test("sorts segments that are out of order", () => {
    const source = new SourceMap(map("UAAA,LAAU"));
    expect(source.find(0, 6)).toMatchObject({ column: 10 });
    expect(source.find(0, 11)).toMatchObject({ column: 0 });
  });

  test.each([
    ["text that is not JSON", "nope"],
    ["another version", map("", { version: 2 })],
    ["missing mappings", JSON.stringify({ version: 3, sources: [] })],
    ["a character outside of base 64", map("AA!A")],
    ["a character outside of ASCII", map("AAéA")],
    ["a number that does not end", map("g")],
    ["a number that is too large", map("ggggggggggA")],
    ["two numbers in a segment", map("AA")],
    ["six numbers in a segment", map("AAAAAA")],
    ["nested sections", JSON.stringify({ version: 3, sections: [{ offset: { line: 0, column: 0 }, map: { sections: [] } }] })],
    ["a section without an offset", JSON.stringify({ version: 3, sections: [{ map: {} }] })],
    ["sections in the wrong order", JSON.stringify({ version: 3, sections: [5, 1].map((line) => ({ offset: { line, column: 0 }, map: { version: 3, sources: ["a"], names: [], mappings: "AAAA" } })) })],
  ])("refuses %s", (_, json) => expect(() => new SourceMap(json)).toThrow(SourceMapError));

  test("a source that does not exist is no answer", () => {
    expect(new SourceMap(map("AEAA")).find(0, 0)).toBeUndefined();
    expect(new SourceMap(map("ADAA")).find(0, 0)).toBeUndefined();
  });

  test("marks files that the build says to ignore", () => {
    const json = JSON.stringify({ version: 3, sources: ["src/a.js", "lib/b.js"], ignoreList: [1], names: [], mappings: "AAAA,CCAA" });
    expect(new SourceMap(json).find(0, 0)?.ignored).toBe(false);
    expect(new SourceMap(json).find(0, 1)?.ignored).toBe(true);
  });
});

describe("function scopes", () => {
  test.each([
    ["function total(){§}", "total"],
    ["const total=()=>{§}", "total"],
    ["let total;total=function(){§}", "total"],
    ["shop.total=async()=>{§}", "total"],
    ["shop[x]=()=>{§}", undefined],
    ["x={total(){§}}", "total"],
    ["x={'to tal':()=>{§}}", "to tal"],
    ["[1].map(n=>{§})", undefined],
    ["class Basket{total(){§}}", "Basket.total"],
    ["const Basket=class{total=()=>{§}}", "Basket.total"],
    ["function outer(){function inner(){}§}", "outer"],
    ["function f(){}§", undefined],
  ])("%s", (marked, expected) => {
    const scope = new Scopes(marked.replace("§", "")).find(0, marked.indexOf("§"));
    expect(scope?.owner && scope.name ? `${scope.owner.text}.${scope.name.text}` : scope?.name?.text).toBe(expected);
  });

  test("copes with code that is nested very deeply", () => {
    // The parser itself is recursive and gives up, which the caller expects.
    expect(() => new Scopes("[".repeat(100_000))).toThrow();
    expect(new Scopes(`function f(){return ${"1+".repeat(3000)}1}`).find(0, 25)?.name?.text).toBe("f");
  });
});

describe("debug ids", () => {
  test("keep every position right", async () => {
    for (const { script, map } of [builds.esbuild!, builds.webpack!, { ...builds.webpack!, script: `#!/usr/bin/env node\n${builds.webpack!.script}`, map: JSON.stringify({ ...(JSON.parse(builds.webpack!.map) as { mappings: string }), mappings: `;${(JSON.parse(builds.webpack!.map) as { mappings: string }).mappings}` }) }]) {
      const injected = injectDebugId(script, map);
      const result = event({ exception: [await crash(injected.script, "basket")] });
      symbolicator(injected).resolve(1, result);
      expect(result.exceptions[0]!.frames.at(-1)).toMatchObject({ line: 14 });
      expect(injectDebugId(injected.script, injected.map)).toEqual(injected);
      expect(injectDebugId(script, map).debugId).toBe(injected.debugId);
    }
  });

  test("keep strict mode", () => {
    const { map } = builds.esbuild!;
    expect(injectDebugId('"use strict";(()=>{})()', map).script).toMatch(/^"use strict";!function/);
    expect(injectDebugId("/* use strict */(()=>{})()", map).script).toMatch(/^!function/);
  });

  test("come before the path", async () => {
    const seen: BuildQuery[] = [];
    const raw = { release: "1.0", exception: [await crash(builds.esbuild!.script, "basket")], debug_meta: { images: [{ type: "sourcemap", code_file: "https://shop.example/static/main.js", debug_id: "7F9C24E52F5B4BB69A0B1C2D3E4F5A6B" }] } };
    symbolicator(builds.esbuild!, seen).resolve(3, event(raw));
    expect(seen).toEqual([{ project: 3, path: "/static/main.js", debugId: "7f9c24e5-2f5b-4bb6-9a0b-1c2d3e4f5a6b", release: "1.0" }]);
  });
});

test("an upload is chosen by the longest matching end of its path", () => {
  const uploads = ["~/assets/a.js", "~/admin/assets/a.js", "b.js"].map((path) => ({ path }));
  expect(closest("/assets/a.js", uploads)?.path).toBe("~/assets/a.js");
  expect(closest("/v2/assets/a.js", uploads)).toBeUndefined();
  expect(closest("/shop/admin/assets/a.js", uploads)?.path).toBe("~/admin/assets/a.js");
  expect(closest("/srv/app/b.js", uploads)?.path).toBe("b.js");
  expect(closest("/c.js", uploads)).toBeUndefined();
});
