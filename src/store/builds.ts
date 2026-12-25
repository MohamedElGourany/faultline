import { brotliCompressSync, brotliDecompressSync, constants } from "node:zlib";
import { readDebugId } from "../sourcemaps/inject.ts";
import { SourceMap } from "../sourcemaps/map.ts";
import { closest, type BuildFile, type BuildFiles, type BuildQuery } from "../sourcemaps/symbolicate.ts";
import type { Db } from "./db.ts";

export interface Upload {
  path: string;
  release?: string;
  dist?: string;
  script: string;
  map: string;
}

const pack = (text: string): Buffer => brotliCompressSync(text, { params: { [constants.BROTLI_PARAM_QUALITY]: 5 } });
const unpack = (bytes: Uint8Array): string => brotliDecompressSync(bytes).toString();

/** Stores a script with its map. Throws a `SourceMapError` if the map cannot be read. */
export function saveBuildFile(db: Db, project: number, upload: Upload, now = Date.now()): { debugId: string | undefined; segments: number } {
  const { segments } = new SourceMap(upload.map);
  const debugId = readDebugId(upload.script, upload.map);
  const [script, map] = [pack(upload.script), pack(upload.map)];
  db.transaction(() => {
    if (debugId) db.run("DELETE FROM build_file WHERE project_id = ? AND debug_id = ?", project, debugId);
    else db.run("DELETE FROM build_file WHERE project_id = ? AND release IS ? AND dist IS ? AND path = ?", project, upload.release, upload.dist, upload.path);
    db.run(
      "INSERT INTO build_file (project_id, debug_id, release, dist, path, name, script, map, bytes, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      project, debugId, upload.release, upload.dist, upload.path, nameOf(upload.path), script, map, script.length + map.length, now,
    );
  });
  return { debugId, segments };
}

const nameOf = (path: string): string => path.slice(path.lastIndexOf("/") + 1);

/** Finds uploads by debug id, or else by release and path. */
export class StoredBuildFiles implements BuildFiles {
  readonly #db: Db;

  constructor(db: Db) {
    this.#db = db;
  }

  find({ project, debugId, release, dist, path }: BuildQuery): number | undefined {
    if (debugId) {
      const row = this.#db.get<{ id: number }>("SELECT id FROM build_file WHERE project_id = ? AND debug_id = ?", project, debugId);
      if (row) return row.id;
    }
    if (!release) return undefined;
    const rows = this.#db.all<{ id: number; path: string }>(
      "SELECT id, path FROM build_file WHERE project_id = ? AND release = ? AND name = ? AND (dist IS NULL OR dist IS ?)",
      project, release, nameOf(path), dist,
    );
    return closest(path, rows)?.id;
  }

  read(id: number): BuildFile | undefined {
    const row = this.#db.get<{ script: Uint8Array; map: Uint8Array }>("SELECT script, map FROM build_file WHERE id = ?", id);
    return row && { id, script: unpack(row.script), map: unpack(row.map) };
  }
}
