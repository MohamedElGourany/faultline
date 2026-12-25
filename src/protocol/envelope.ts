/**
 * The envelope format: a line of JSON headers, then items, each with its own line of headers and a payload.
 * https://develop.sentry.dev/sdk/foundations/envelopes/
 */
export interface EnvelopeItem {
  type: string;
  headers: Record<string, unknown>;
  payload: Buffer;
}

export interface Envelope {
  headers: Record<string, unknown>;
  items: EnvelopeItem[];
}

/** The request is not what the protocol describes. The message goes back to the sender. */
export class ProtocolError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const NEWLINE = 10;
const MAX_ITEMS = 1000;

export function parseEnvelope(body: Buffer): Envelope {
  let at = 0;

  const readHeaders = (what: string): Record<string, unknown> => {
    let end = body.indexOf(NEWLINE, at);
    if (end < 0) end = body.length;
    const value = parseObject(body.subarray(at, end));
    if (!value) throw new ProtocolError(400, `invalid ${what} headers`);
    at = Math.min(end + 1, body.length);
    return value;
  };

  if (body.length === 0) throw new ProtocolError(400, "empty envelope");
  const headers = readHeaders("envelope");
  const items: EnvelopeItem[] = [];

  while (at < body.length) {
    // Old SDKs end an envelope with more than one newline.
    if (body[at] === NEWLINE) {
      at++;
      continue;
    }
    if (items.length === MAX_ITEMS) throw new ProtocolError(400, `more than ${MAX_ITEMS} items`);

    const itemHeaders = readHeaders("item");
    const { type, length } = itemHeaders;
    if (typeof type !== "string") throw new ProtocolError(400, "item without a type");

    let end: number;
    if (length === undefined || length === null) {
      end = body.indexOf(NEWLINE, at);
      if (end < 0) end = body.length;
    } else {
      if (typeof length !== "number" || !Number.isSafeInteger(length) || length < 0) {
        throw new ProtocolError(400, "invalid item length");
      }
      end = at + length;
      if (end > body.length) throw new ProtocolError(400, "the envelope ends inside an item");
      if (end < body.length && body[end] !== NEWLINE) throw new ProtocolError(400, "item longer than its length");
    }
    items.push({ type, headers: itemHeaders, payload: body.subarray(at, end) });
    at = end + 1;
  }
  return { headers, items };
}

/** Parses a JSON object, or returns nothing if it is something else. */
export function parseObject(bytes: Buffer): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(bytes.toString("utf8"));
    return isObject(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

export function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
