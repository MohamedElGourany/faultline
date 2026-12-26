import type { Event, Frame } from "../protocol/event.ts";
import { SourceMap } from "./map.ts";
import { Scopes, type Name } from "./scopes.ts";

/** A script of a build with its source map, as uploaded. */
export interface BuildFile {
  id: number;
  script: string;
  map: string;
}

export interface BuildQuery {
  project: number;
  debugId?: string;
  release?: string;
  dist?: string;
  /** The path part of the address in the stack frame. */
  path: string;
}

export interface BuildFiles {
  /** Finds an upload without reading it, so that a hit in the cache stays cheap. */
  find(query: BuildQuery): number | undefined;
  read(id: number): BuildFile | undefined;
}

interface Loaded {
  map: SourceMap;
  scopes?: Scopes;
  bytes: number;
}

/** Parsing takes at least 20 times the size of a script in memory, for a moment. */
const MAX_PARSED = 6_000_000;

/** Replaces positions in built files by the original ones. */
export class Symbolicator {
  readonly #files: BuildFiles;
  readonly #cache = new Map<number, Loaded | undefined>();
  readonly #maxBytes: number;
  #bytes = 0;

  constructor(files: BuildFiles, maxBytes = 200_000_000) {
    this.#files = files;
    this.#maxBytes = maxBytes;
  }

  /** Changes the frames of the event in place. Says whether it found anything. */
  resolve(project: number, event: Event): boolean {
    const scripts = new Map(event.scripts.map((script) => [script.file, script.debugId]));
    // Asked once per file, not once per frame.
    const found = new Map<string, Loaded | undefined>();
    let changed = false;
    for (const exception of event.exceptions) {
      for (const frame of exception.frames) {
        if (frame.built || !frame.line || !frame.column) continue;
        const address = frame.path ?? frame.file;
        if (!/\.[cm]?jsx?(?:\?.*)?$/.test(address) && !scripts.has(address)) continue;
        if (!found.has(address)) {
          const debugId = scripts.get(address) ?? scripts.get(frame.file);
          const id = this.#files.find({
            project,
            path: pathOf(address),
            ...(debugId && { debugId }),
            ...(event.release && { release: event.release }),
            ...(event.dist && { dist: event.dist }),
          });
          found.set(address, id === undefined ? undefined : this.#load(id));
        }
        const file = found.get(address);
        if (file && resolveFrame(frame, file)) changed = true;
      }
    }
    return changed;
  }

  /** Forgets uploads that were replaced or deleted. */
  clear(): void {
    this.#cache.clear();
    this.#bytes = 0;
  }

  #load(id: number): Loaded | undefined {
    if (this.#cache.has(id)) {
      const hit = this.#cache.get(id);
      // The map keeps the order of insertion, so the first entry is the one that was not used for the longest time.
      this.#cache.delete(id);
      this.#cache.set(id, hit);
      return hit;
    }
    const loaded = this.#read(id);
    this.#cache.set(id, loaded);
    this.#bytes += loaded?.bytes ?? 0;
    for (const [oldest, entry] of this.#cache) {
      if (this.#bytes <= this.#maxBytes || oldest === id) break;
      this.#cache.delete(oldest);
      this.#bytes -= entry?.bytes ?? 0;
    }
    return loaded;
  }

  #read(id: number): Loaded | undefined {
    const file = this.#files.read(id);
    if (!file) return undefined;
    let map: SourceMap;
    try {
      map = new SourceMap(file.map);
    } catch {
      // Uploads are checked, so this is a map that an older version accepted. The event is still worth keeping.
      return undefined;
    }
    let scopes: Scopes | undefined;
    try {
      if (file.script.length <= MAX_PARSED) scopes = new Scopes(file.script);
    } catch {
      // The position is still right, only the name of the function is missing.
    }
    return { map, ...(scopes && { scopes }), bytes: map.bytes + (scopes?.bytes ?? 0) };
  }
}

function resolveFrame(frame: Frame, { map, scopes }: Loaded): boolean {
  const line = frame.line! - 1;
  const column = frame.column! - 1;
  const original = map.find(line, column);
  if (!original) return false;

  const scope = scopes?.find(line, column);
  const nameOf = (name: Name | undefined): string | undefined => {
    if (!name) return undefined;
    const origin = map.find(name.line, name.column);
    if (origin?.name && origin.start === name.column) return origin.name;
    return name.text.length > 2 ? name.text : undefined;
  };
  const [owner, name] = [nameOf(scope?.owner), nameOf(scope?.name)];
  const fn = owner && name ? `${owner}.${name}` : (name ?? "");

  frame.built = { file: frame.path ?? frame.file, fn: frame.fn, line: frame.line!, column: frame.column! };
  frame.file = original.file;
  frame.line = original.line + 1;
  frame.column = original.column + 1;
  // At the top level of a file there is no function. Without scopes, a readable name is better than none.
  frame.fn = scopes ? fn : frame.fn.split(".").every((part) => part.length <= 2) ? "" : frame.fn;
  frame.inApp = !original.ignored;
  delete frame.path;
  delete frame.module;
  delete frame.code;
  delete frame.before;
  delete frame.after;
  const context = map.context(original, 5);
  if (context) Object.assign(frame, context);
  return true;
}

/** "https://shop.example/assets/a.js?v=1" becomes "/assets/a.js". */
export function pathOf(address: string): string {
  return address.replace(/[?#].*$/, "").replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]*/i, "").replaceAll("\\", "/") || "/";
}

/**
 * Chooses the upload whose path shares the longest end with the path in the frame. The file name has to match, and
 * if two uploads are equally close, neither is taken: a wrong stack trace is worse than an unreadable one.
 */
export function closest<T extends { path: string }>(path: string, uploads: readonly T[]): T | undefined {
  const wanted = path.split("/").filter(Boolean).reverse();
  let best: T | undefined;
  let bestLength = 0;
  let tie = false;
  for (const upload of uploads) {
    const parts = upload.path.split("/").filter((part) => part && part !== "~" && part !== ".").reverse();
    let length = 0;
    while (length < parts.length && parts[length] === wanted[length]) length++;
    if (length === 0) continue;
    if (length === wanted.length && length === parts.length) return upload;
    tie = length === bestLength;
    if (length > bestLength) [best, bestLength] = [upload, length];
  }
  return tie ? undefined : best;
}
