import { createHash } from "node:crypto";
import type { Event, Exception } from "../protocol/event.ts";
import { identify, withoutRepeats, type Reason } from "./frames.ts";
import { parameterize } from "./parameterize.ts";

/**
 * Decides which events are the same problem. Two events are in one group exactly if their hashes are equal. The
 * result also says how the hash came about, because a decision that nobody can check is not worth much.
 */
export interface Grouping {
  hash: string;
  method: "stack" | "message" | "type" | "custom";
  parts: Part[];
  /** Finer hashes, with which a group can be split by hand. */
  finer: Record<SplitBy, string>;
}

export type SplitBy = "message" | "callers" | "transaction";

export interface Part {
  /** Which exception this is about, or what other text was used. */
  title: string;
  /** What went into the hash, from the crash outwards. */
  used: string[];
  /** For each frame of the exception, from the caller to the crash: used, or why not. */
  frames?: ("used" | Reason)[];
}

export interface Options {
  /** How many frames of the program count, from the crash outwards. */
  depth: number;
  /** When the code of the line that failed counts. "raised": only if that line raises the error itself. */
  code: "never" | "raised" | "always";
  chain: "all" | "outer" | "root";
}

/** Chosen with `npm run eval -- --variants`, which shows how other choices do on the labelled cases. */
export const defaults: Options = { depth: 1, code: "raised", chain: "all" };

export function groupEvent(event: Event, options: Options = defaults): Grouping {
  const automatic = groupAutomatically(event, options);
  const finer: Grouping["finer"] = {
    message: hash("message", parameterize(messageOf(event))),
    callers: hash("callers", ...event.exceptions.flatMap((exception) => stackOf(exception, { ...options, depth: Infinity }, false).used)),
    transaction: hash("transaction", parameterize(event.transaction ?? "")),
  };
  const custom = event.fingerprint;
  if (!custom || (custom.length === 1 && isDefault(custom[0]!))) return { ...automatic, finer };

  const values = custom.map((part) =>
    isDefault(part)
      ? automatic.hash
      : part.replace(/\{\{\s*(transaction|type|message|level)\s*\}\}/g, (_, name: string) =>
          name === "transaction" ? (event.transaction ?? "") : name === "level" ? event.level : name === "type" ? (event.exceptions.at(-1)?.type ?? "") : messageOf(event),
        ),
  );
  return {
    hash: hash("custom", ...values),
    method: "custom",
    parts: [
      { title: "fingerprint set by the program", used: custom.map((part) => (isDefault(part) ? "the automatic grouping" : part)) },
      ...(custom.some(isDefault) ? automatic.parts : []),
    ],
    finer,
  };
}

const isDefault = (part: string): boolean => /^\{\{\s*default\s*\}\}$/.test(part);

function messageOf(event: Event): string {
  return event.exceptions.at(-1)?.value || event.message?.template || event.message?.text || "";
}

function groupAutomatically(event: Event, options: Options): Omit<Grouping, "finer"> {
  const exceptions = select(event.exceptions.filter((exception) => exception.type || !exception.synthetic), options);

  let stacks = exceptions.map((exception) => ({ exception, ...stackOf(exception, options, false) }));
  // Which function of a library failed only matters if no code of the program was involved at all.
  if (stacks.every((stack) => stack.used.length === 0)) {
    stacks = exceptions.map((exception) => ({ exception, ...stackOf(exception, options, true) }));
  }
  if (stacks.some((stack) => stack.used.length > 0)) {
    const parts = new Map<string, Part>();
    const inGroups: string[] = [];
    for (const { exception, used, labels, frames } of stacks) {
      const type = cleanType(exception.type);
      const key = JSON.stringify([type, ...used]);
      // Of the failures in a group, such as from `Promise.all`, neither the number nor the order counts.
      if (parts.has(key)) continue;
      parts.set(key, { title: type || "Error", used: labels, frames });
      inGroups.push(key);
    }
    const isGroup = exceptions.some((exception) => exception.isGroup);
    return { hash: hash("stack", ...(isGroup ? inGroups.sort() : inGroups)), method: "stack", parts: [...parts.values()] };
  }

  const main = exceptions.at(-1);
  if (main) {
    const type = cleanType(main.type);
    const message = parameterize(main.value);
    return {
      hash: hash("message", type, message),
      method: "message",
      parts: [{ title: type || "Error", used: message ? [message] : [], frames: stacks.at(-1)!.frames }],
    };
  }

  const message = event.message?.template ? event.message.template.trim() : parameterize(messageOf(event));
  if (message) return { hash: hash("message", "", message), method: "message", parts: [{ title: "message", used: [message] }] };
  return {
    hash: hash("type", event.platform, event.transaction ?? ""),
    method: "type",
    parts: [{ title: "event without a message", used: event.transaction ? [event.transaction] : [] }],
  };
}

function select(exceptions: Exception[], options: Options): Exception[] {
  if (options.chain === "outer") return exceptions.slice(-1);
  if (options.chain === "root") return exceptions.slice(0, 1);
  return exceptions;
}

const RAISES = /(?:^|[;{)\s])(?:throw|raise)\s/;

interface Stack {
  /** What counts, from the crash outwards. */
  used: string[];
  labels: string[];
  frames: ("used" | Reason)[];
}

function stackOf(exception: Exception, options: Options, libraries: boolean): Stack {
  const verdicts = exception.frames.map(identify);
  const usable = (inApp: boolean): number[] =>
    verdicts.flatMap((verdict, index) => (verdict.use && (exception.frames[index]!.inApp || !inApp) ? [index] : []));

  // Libraries around minified code say nothing about it.
  const hidden = verdicts.some((verdict, index) => !verdict.use && verdict.why === "minified" && exception.frames[index]!.inApp);
  const candidates = usable(!libraries || hidden);

  const key = (index: number): string => {
    const verdict = verdicts[index]!;
    return verdict.use ? verdict.identity.key : "";
  };
  const single = withoutRepeats(candidates.map(key)).map((position) => candidates[position]!);
  const chosen = single.slice(-options.depth).reverse();

  const frames = verdicts.map((verdict, index): "used" | Reason => {
    if (chosen.includes(index)) return "used";
    if (!verdict.use) return verdict.why;
    if (single.includes(index)) return "beyond";
    return candidates.includes(index) ? "repeated" : "library";
  });
  const used = chosen.map(key);
  const labels = chosen.map((index) => {
    const verdict = verdicts[index]!;
    return verdict.use ? verdict.identity.label : "";
  });
  // A function can crash in many ways, and the line moves and changes. But if it raises an error on purpose, that
  // line is what tells one reason from another.
  const code = exception.frames[chosen[0] ?? -1]?.code?.trim() ?? "";
  if (code && labels.length > 0 && (options.code === "always" || (options.code === "raised" && RAISES.test(code)))) {
    used.push(code.replace(/\s+/g, ""));
    labels.push(`the line \`${code.length > 90 ? `${code.slice(0, 90)}…` : code}\``);
  }
  return { used, labels, frames };
}

/** `django.db.utils.OperationalError` and `OperationalError` are the same. A minified name says nothing. */
function cleanType(type: string): string {
  const name = type.split(/[.:\\/]+/).at(-1) ?? type;
  return name.length <= 2 ? "" : name;
}

function hash(...parts: string[]): string {
  const sum = createHash("sha256");
  // With the length in front, ["ab", "c"] and ["a", "bc"] differ.
  for (const part of parts) sum.update(`${part.length}:${part}`);
  return sum.digest("hex").slice(0, 32);
}
