import { execFile } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import * as esbuild from "esbuild";
import { afterEach, beforeEach, expect, test } from "vitest";
import { Db } from "../src/store/db.ts";
import { testServer } from "./server.ts";

const run = promisify(execFile);
const here = (path: string): string => fileURLToPath(new URL(path, import.meta.url));

let folder: string;
beforeEach(() => void (folder = mkdtempSync(join(tmpdir(), "faultline-cli-"))));
afterEach(() => rmSync(folder, { recursive: true }));

async function faultline(args: string[], env: Record<string, string> = {}): Promise<{ code: number; out: string; problem: string }> {
  try {
    const { stdout, stderr } = await run(process.execPath, [here("../src/cli.ts"), ...args], { cwd: folder, env: { ...process.env, ...env } });
    return { code: 0, out: stdout, problem: stderr };
  } catch (error) {
    const { code, stdout, stderr } = error as { code: number; stdout: string; stderr: string };
    return { code, out: stdout, problem: stderr };
  }
}

test("projects, people and backups", async () => {
  const added = await faultline(["project", "add", "My shop", "--public-url", "https://errors.example.com"]);
  expect(added).toMatchObject({ code: 0, problem: "" });
  expect(added.out).toMatch(/^https:\/\/[0-9a-f]{32}@errors\.example\.com\/1\n$/);
  expect((await faultline(["user", "add", "ann@example.com", "--admin"])).out).toMatch(/\/welcome#[\w-]{43}\n$/);
  expect((await faultline(["user", "link", "ann@example.com"])).out).toMatch(/\/welcome#/);
  expect(await faultline(["user", "link", "bob@example.com"])).toMatchObject({ code: 1, problem: "There is no account for bob@example.com.\n" });
  expect((await faultline(["backup", "copy.db"])).code).toBe(0);
  const copy = new Db(join(folder, "copy.db"));
  expect(copy.get("SELECT name FROM project")).toMatchObject({ name: "My shop" });
  copy.close();
  expect((await faultline(["backup", "copy.db"])).problem).toBe("copy.db exists already.\n");
});

test("mistakes are explained in one line", async () => {
  for (const args of [["strat"], ["start", "--prot", "1"], ["start", "--port", "x"], ["start", "--public-url", "errors.example.com"], ["project", "add"], ["sourcemaps", "upload"], ["sourcemaps", "upload", "."], ["sourcemaps", "inject", "nowhere"]]) {
    const { code, problem } = await faultline(args);
    expect(code, args.join(" ")).toBe(1);
    expect(problem.trim().split("\n"), args.join(" ")).toHaveLength(1);
  }
  expect((await faultline(["help"])).out).toContain("faultline demo");
});

test("source maps next to the script, inside of it and elsewhere are found, and everything is uploaded", async () => {
  const dist = join(folder, "dist");
  mkdirSync(join(dist, "node_modules/x"), { recursive: true });
  const build = (outfile: string, sourcemap: boolean | "inline") => esbuild.build({ entryPoints: [here("fixtures/shop/main.js")], bundle: true, minify: true, format: "iife", outfile, sourcemap });
  await build(join(dist, "app.js"), true);
  await build(join(dist, "inline.js"), "inline");
  await build(join(dist, "node_modules/x/lib.js"), true);
  mkdirSync(join(dist, "maps"));
  cpSync(join(dist, "app.js.map"), join(dist, "maps/moved.map"));
  writeFileSync(join(dist, "moved.js"), readFileSync(join(dist, "app.js"), "utf8").replace("app.js.map", "maps/moved.map"));
  writeFileSync(join(dist, "plain.js"), "alert(1)");

  const server = await testServer();
  const project = server.addProject("Shop");
  const admin = await server.addPerson("ann@example.com", { admin: true });
  const { token } = (await admin<{ token: string }>("POST", "/projects/shop/upload-tokens", { name: "CI" })).body;

  expect((await faultline(["sourcemaps", "upload", "dist", "--url", server.url], { FAULTLINE_TOKEN: token })).problem).toContain("has no debug id");
  const injected = await faultline(["sourcemaps", "inject", "dist"]);
  expect(injected.out).toContain("2 of 3 scripts got a debug id.");
  expect((await faultline(["sourcemaps", "inject", "dist"])).out).toBe("inline.js: skipped, because its map is inside of the script\n0 of 3 scripts got a debug id.\n");
  const uploaded = await faultline(["sourcemaps", "upload", "dist", "--url", server.url, "--release", "1.0", "--prefix", "/assets/"], { FAULTLINE_TOKEN: token });
  expect(uploaded).toMatchObject({ code: 0, problem: "" });
  expect(server.db.all("SELECT path FROM build_file WHERE project_id = ? ORDER BY path", project.id)).toMatchObject([{ path: "/assets/app.js" }, { path: "/assets/inline.js" }, { path: "/assets/moved.js" }]);
  expect((await faultline(["sourcemaps", "upload", "dist", "--url", server.url, "--token", "fl_wrongwrongwrongwrongwrong", "--release", "1.0"])).problem).toContain("not valid");
  writeFileSync(join(dist, "app.js.map"), "{}");
  expect((await faultline(["sourcemaps", "upload", "dist", "--url", server.url, "--token", token, "--release", "1.0"])).problem).toContain("only version 3 is supported");
  await server.stop();
  expect(existsSync(server.folder)).toBe(false);
});
