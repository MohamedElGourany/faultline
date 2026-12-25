import type { IncomingHttpHeaders } from "node:http";
import { ProtocolError } from "./envelope.ts";

export interface Credentials {
  key: string;
  /** The project named by an envelope DSN. */
  project?: string;
}

export function parseDsn(dsn: string): Credentials {
  let url: URL;
  try {
    url = new URL(dsn);
  } catch {
    throw new ProtocolError(400, "invalid DSN");
  }
  const project = url.pathname.split("/").filter(Boolean).at(-1);
  if (!url.username || !project) throw new ProtocolError(400, "invalid DSN");
  return { key: url.username, project };
}

/** `Sentry sentry_version=7, sentry_key=abc, sentry_client=...` */
function keyFromHeader(header: string | string[] | undefined): string | undefined {
  const text = Array.isArray(header) ? header[0] : header;
  if (!text || !/^sentry\s/i.test(text)) return undefined;
  for (const part of text.slice(7).split(",")) {
    const [name, value] = part.split("=", 2);
    if (name?.trim() === "sentry_key") return value?.trim();
  }
  return undefined;
}

/**
 * A key may arrive in a header, in the query and as a DSN inside the envelope. Any one is enough,
 * and if there are several they have to agree.
 */
export function readKey(
  headers: IncomingHttpHeaders,
  query: URLSearchParams,
  project: string,
  envelopeDsn?: unknown,
): string {
  const keys = [
    keyFromHeader(headers["x-sentry-auth"]),
    keyFromHeader(headers.authorization),
    query.get("sentry_key") ?? undefined,
  ];
  if (typeof envelopeDsn === "string") {
    const dsn = parseDsn(envelopeDsn);
    if (dsn.project !== project) throw new ProtocolError(403, "the DSN in the envelope is for another project");
    keys.push(dsn.key);
  }
  const given = new Set(keys.filter((key) => key !== undefined && key !== ""));
  if (given.size > 1) throw new ProtocolError(403, "the request carries different keys");
  const [key] = given;
  if (key === undefined) throw new ProtocolError(403, "missing sentry_key");
  return key;
}
