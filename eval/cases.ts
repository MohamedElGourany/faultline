import { readFileSync } from "node:fs";
import { Scrubber } from "../src/privacy/scrub.ts";
import { readEvent, type Event } from "../src/protocol/event.ts";

export interface LabelledEvent {
  bug: string;
  category: string;
  event: Event;
}

/** Reads the cases and turns each into what an SDK would send, so that they pass through the same code as real events. */
export function readCases(file: string): LabelledEvent[] {
  const result: LabelledEvent[] = [];
  let category = "";
  let bug = "";
  let lines: string[] = [];
  const flush = (): void => {
    if (lines.length > 0) {
      const event = readEvent(toRaw(lines), { receivedAt: Date.UTC(2026, 11, 1) }, new Scrubber());
      result.push({ bug: `${category}: ${bug}`, category, event });
    }
    lines = [];
  };
  for (const line of readFileSync(new URL(file, import.meta.url), "utf8").split("\n")) {
    if (line.startsWith("#") || line.trim() === "") continue;
    const [, mark, name] = /^(==?|--)(?: (.*))?$/.exec(line) ?? [];
    if (!mark) {
      lines.push(line);
      continue;
    }
    flush();
    if (mark === "==") category = name ?? "";
    if (mark === "=") bug = name ?? "";
  }
  flush();
  return result;
}

interface RawException {
  type: string;
  value: string;
  mechanism: Record<string, unknown>;
  stacktrace?: { frames: Record<string, unknown>[] };
}

function toRaw(lines: string[]): Record<string, unknown> {
  const raw: Record<string, unknown> = {};
  const exceptions: RawException[] = [];
  for (const line of lines) {
    const field = /^(message|template|fingerprint|transaction): (.*)$/.exec(line);
    if (field) {
      const [, name, value] = field as unknown as [string, string, string];
      if (name === "fingerprint") raw.fingerprint = value.split(", ");
      else if (name === "template") raw.logentry = { message: value };
      else raw[name] = value;
      continue;
    }
    const frame = /^\s+at (?:(.*) )?\((.*?)(?::(\d+))?(?::(\d+))?\)(?: \| (.*))?$/.exec(line);
    if (frame) {
      const [, name, file, row, column, code] = frame;
      const exception = exceptions.at(-1);
      if (!exception) throw new Error(`a frame without an exception: ${line}`);
      exception.stacktrace ??= { frames: [] };
      // SDKs send the crash last.
      exception.stacktrace.frames.unshift({
        function: name ?? "?",
        filename: file,
        ...(row && { lineno: Number(row) }),
        ...(column && { colno: Number(column) }),
        ...(code !== undefined && { context_line: code }),
        ...(file === "<anonymous>" && { in_app: false }),
      });
      continue;
    }
    const head = /^(Caused by: |Group member: )?([\w.$]+): (.*)$/.exec(line);
    if (!head) throw new Error(`cannot read: ${line}`);
    const [, relation, type, value] = head as unknown as [string, string | undefined, string, string];
    exceptions.push({ type, value, mechanism: { exception_id: exceptions.length, ...(relation && { parent_id: 0 }) } });
    if (relation?.startsWith("Group")) exceptions[0]!.mechanism.is_exception_group = true;
  }
  if (exceptions.length > 0) raw.exception = { values: exceptions.reverse() };
  return raw;
}
