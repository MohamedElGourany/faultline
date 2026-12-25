import { readdirSync, readFileSync, statSync, writeFileSync, existsSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { gzipSync } from "node:zlib";
import { UsageError } from "../config.ts";
import { injectDebugId, readDebugId } from "../sourcemaps/inject.ts";

export interface BuiltFile {
  /** Relative to the folder, with forward slashes. */
  path: string;
  scriptFile: string;
  script: string;
  /** Missing if the map is part of the script. */
  mapFile?: string;
  map: string;
}

const REFERENCE = /\/\/[#@] sourceMappingURL=(\S+)\s*$/m;

/** Finds the scripts in a folder that have a source map: next to them, inside of them, or at the address they name. */
export function findBuiltFiles(folder: string): BuiltFile[] {
  if (!existsSync(folder) || !statSync(folder).isDirectory()) throw new UsageError(`${folder} is not a folder.`);
  const found: BuiltFile[] = [];
  for (const item of readdirSync(folder, { recursive: true, withFileTypes: true })) {
    if (!item.isFile() || !/\.[cm]?js$/.test(item.name) || /(?:^|[\\/])node_modules(?:[\\/]|$)/.test(relative(folder, item.parentPath))) continue;
    const scriptFile = join(item.parentPath, item.name);
    const script = readFileSync(scriptFile, "utf8");
    const reference = REFERENCE.exec(script.slice(-20_000_000))?.[1];
    const path = relative(folder, scriptFile).replaceAll("\\", "/");
    const inline = /^data:application\/json[^,]*?(;base64)?,(.*)$/.exec(reference ?? "");
    if (inline) {
      found.push({ path, scriptFile, script, map: inline[1] ? Buffer.from(inline[2]!, "base64").toString() : decodeURIComponent(inline[2]!) });
      continue;
    }
    const candidates = [reference && !/^[a-z]+:/i.test(reference) ? join(dirname(scriptFile), decodeURIComponent(reference.replace(/[?#].*$/, ""))) : "", `${scriptFile}.map`];
    const mapFile = candidates.find((file) => file !== "" && existsSync(file));
    if (mapFile) found.push({ path, scriptFile, script, mapFile, map: readFileSync(mapFile, "utf8") });
  }
  return found;
}

export function injectFolder(folder: string, print: (line: string) => void): void {
  const files = findBuiltFiles(folder);
  let changed = 0;
  for (const file of files) {
    if (!file.mapFile) {
      print(`${file.path}: skipped, because its map is inside of the script`);
      continue;
    }
    if (readDebugId(file.script, file.map)) continue;
    const injected = injectDebugId(file.script, file.map);
    writeFileSync(file.scriptFile, injected.script);
    writeFileSync(file.mapFile, injected.map);
    print(`${file.path}: ${injected.debugId}`);
    changed++;
  }
  print(`${changed} of ${files.length} scripts got a debug id.`);
}

export interface UploadOptions {
  folder: string;
  url: string;
  token: string;
  release?: string;
  dist?: string;
  prefix: string;
}

export async function uploadFolder(options: UploadOptions, print: (line: string) => void): Promise<void> {
  const files = findBuiltFiles(options.folder);
  if (files.length === 0) throw new UsageError(`There are no scripts with source maps in ${options.folder}.`);
  for (const { path, script, map } of files) {
    const debugId = readDebugId(script, map);
    if (!debugId && !options.release) throw new UsageError(`${path} has no debug id. Run "faultline sourcemaps inject" before, or name the release.`);
    const address = `${options.prefix.replace(/\/+$/, "")}/${path}`.replace(/^\/+/, "/");
    const response = await fetch(new URL("/api/builds", options.url), {
      method: "POST",
      headers: { Authorization: `Bearer ${options.token}`, "Content-Type": "application/json", "Content-Encoding": "gzip" },
      body: gzipSync(JSON.stringify({ path: address, script, map, release: options.release, dist: options.dist })),
    });
    const answer = (await response.json().catch(() => ({}))) as { error?: string };
    if (!response.ok) throw new Error(`${path}: ${answer.error ?? `the server answered with ${response.status}`}`);
    print(`${address}: ${debugId ? `debug id ${debugId}` : `release ${options.release}`}`);
  }
  print(`${files.length} ${files.length === 1 ? "script" : "scripts"} uploaded.`);
}
