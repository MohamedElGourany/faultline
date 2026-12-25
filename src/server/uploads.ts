import type { IncomingMessage, ServerResponse } from "node:http";
import { decodeBody } from "../protocol/encoding.ts";
import { parseObject, ProtocolError } from "../protocol/envelope.ts";
import { OperationError, type Background } from "../process/background.ts";
import type { Upload } from "../store/builds.ts";
import type { Db } from "../store/db.ts";
import { hashToken } from "./accounts.ts";
import { readBody, sendJson } from "./http.ts";

const MAX_UPLOAD = 120_000_000;

/** Takes scripts and source maps from `faultline sourcemaps upload`. */
export class Uploads {
  readonly #db: Db;
  readonly #background: Background;

  constructor(db: Db, background: Background) {
    this.#db = db;
    this.#background = background;
  }

  handle(request: IncomingMessage, response: ServerResponse, url: URL): boolean {
    if (url.pathname !== "/api/builds") return false;
    void this.#answer(request, response);
    return true;
  }

  async #answer(request: IncomingMessage, response: ServerResponse): Promise<void> {
    try {
      if (request.method !== "POST") throw new ProtocolError(405, "only POST is allowed");
      const token = /^Bearer (fl_[\w-]{20,100})$/.exec(request.headers.authorization ?? "")?.[1];
      const row = token && this.#db.get<{ project_id: number }>("UPDATE upload_token SET used_at = ? WHERE token = ? RETURNING project_id", Date.now(), hashToken(token));
      // Before the body is read, so that strangers cannot fill the memory.
      if (!row) throw new ProtocolError(401, "this upload token is not valid");
      const body = parseObject(await decodeBody(await readBody(request, MAX_UPLOAD), request.headers["content-encoding"], MAX_UPLOAD));
      if (!body || typeof body.path !== "string" || typeof body.script !== "string" || typeof body.map !== "string") {
        throw new ProtocolError(400, "path, script and map are required");
      }
      const upload: Upload = { path: body.path.slice(0, 1000), script: body.script, map: body.map };
      if (typeof body.release === "string" && body.release) upload.release = body.release.slice(0, 200);
      if (typeof body.dist === "string" && body.dist) upload.dist = body.dist.slice(0, 64);
      sendJson(response, 200, await this.#background.call("saveBuildFile", row.project_id, upload));
    } catch (error) {
      const refused = error instanceof OperationError && error.reason === "SourceMapError" ? new ProtocolError(400, error.message) : error;
      const status = refused instanceof ProtocolError ? refused.status : 500;
      if (status === 500) console.error("could not store an upload:", error);
      if (!request.complete) response.setHeader("Connection", "close");
      sendJson(response, status, { error: status === 500 ? "the upload could not be stored" : (refused as Error).message });
    }
  }
}
