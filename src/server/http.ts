import type { IncomingMessage, ServerResponse } from "node:http";
import { ProtocolError } from "../protocol/envelope.ts";

/** An answer other than success, with a sentence that is meant for the person in front of the screen. */
export class HttpError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** Bytes of request bodies that are in memory at this moment, over all requests. */
let bytesInFlight = 0;
const MAX_IN_FLIGHT = 150_000_000;

export async function readBody(request: IncomingMessage, limit: number): Promise<Buffer> {
  const announced = Number(request.headers["content-length"] ?? 0);
  if (announced > limit) throw new ProtocolError(413, `larger than ${limit} bytes`);
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for await (const chunk of request as AsyncIterable<Buffer>) {
      size += chunk.length;
      bytesInFlight += chunk.length;
      if (size > limit) throw new ProtocolError(413, `larger than ${limit} bytes`);
      if (bytesInFlight > MAX_IN_FLIGHT) throw new ProtocolError(503, "too many large requests at once");
      chunks.push(chunk);
    }
  } catch (error) {
    if (error instanceof ProtocolError) throw error;
    throw new ProtocolError(400, "the request ended early");
  } finally {
    bytesInFlight -= size;
  }
  return Buffer.concat(chunks, size);
}

export function sendJson(response: ServerResponse, status: number, value: unknown, headers: Record<string, string> = {}): void {
  const body = JSON.stringify(value);
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", ...headers });
  response.end(body);
}

export function clientAddress(request: IncomingMessage, trustProxy: boolean): string {
  const forwarded = trustProxy ? request.headers["x-forwarded-for"] : undefined;
  // The proxy adds the address it saw at the end. Everything before was written by the client.
  const last = (Array.isArray(forwarded) ? forwarded.join(",") : forwarded)?.split(",").at(-1)?.trim();
  return last || (request.socket.remoteAddress ?? "").replace(/^::ffff:/, "");
}
