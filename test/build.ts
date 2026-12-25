import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import * as esbuild from "esbuild";
import webpack from "webpack";

const entry = fileURLToPath(new URL("fixtures/shop/main.js", import.meta.url));

export interface Built {
  script: string;
  map: string;
}

export async function buildWithEsbuild(options: esbuild.BuildOptions = {}): Promise<Built> {
  const result = await esbuild.build({
    entryPoints: [entry], bundle: true, minify: true, sourcemap: true, format: "iife", write: false, outfile: "main.js", ...options,
  });
  const text = (end: string): string => result.outputFiles!.find((file) => file.path.endsWith(end))!.text;
  return { script: text(".js"), map: text(".map") };
}

export async function buildWithWebpack(): Promise<Built> {
  const folder = mkdtempSync(join(tmpdir(), "faultline-webpack-"));
  try {
    await new Promise<void>((resolve, reject) => {
      webpack({ mode: "production", entry, devtool: "source-map", target: "web", output: { path: folder, filename: "main.js" } }, (error, stats) => {
        if (error || stats?.hasErrors()) reject(error ?? new Error(stats?.toString()));
        else resolve();
      });
    });
    if (!readdirSync(folder).includes("main.js.map")) throw new Error("webpack wrote no source map");
    return { script: readFileSync(join(folder, "main.js"), "utf8"), map: readFileSync(join(folder, "main.js.map"), "utf8") };
  } finally {
    rmSync(folder, { recursive: true });
  }
}

/** Runs one step of the program and returns the frames of its crash in the way SDKs send them, the crash last. */
export async function crash(script: string, step: string, value?: unknown): Promise<{ type: string; value: string; stacktrace: { frames: Record<string, unknown>[] } }> {
  const context: Record<string, unknown> = {};
  context.globalThis = context;
  runInNewContext(script, context, { filename: "https://shop.example/static/main.js" });
  let error: Error | undefined;
  try {
    await (context.runShop as (step: string, value: unknown) => unknown)(step, value);
  } catch (caught) {
    error = caught as Error;
  }
  if (!error?.stack) throw new Error(`${step} did not crash`);
  const frames = [...error.stack.matchAll(/^ +at (?:(.*) \()?(https:.*?):(\d+):(\d+)\)?$/gm)].map(([, fn, filename, line, column]) => ({
    function: fn ?? "?", filename, lineno: Number(line), colno: Number(column), in_app: true,
  }));
  return { type: error.name, value: error.message, stacktrace: { frames: frames.reverse() } };
}
