/**
 * Measures the grouping on labelled cases: `npm run eval`.
 *
 * Every pair of events is a question: is this the same bug? "Split" counts pairs of one bug that ended up in
 * different groups, "mixed" counts pairs of different bugs in one group.
 */
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { defaults, groupEvent, type Options } from "../src/grouping/fingerprint.ts";
import type { Event } from "../src/protocol/event.ts";
import { readCases, type LabelledEvent } from "./cases.ts";

export interface Score {
  bugs: number;
  events: number;
  groups: number;
  /** Bugs whose events form exactly one group that holds nothing else. */
  perfect: number;
  precision: number;
  recall: number;
  f1: number;
  mistakes: string[];
}

export function score(cases: LabelledEvent[], group: (event: Event) => string): Score {
  const hashes = cases.map((item) => group(item.event));
  let together = 0;
  let split = 0;
  let mixed = 0;
  const mistakes = new Set<string>();
  const wrong = new Set<string>();
  for (let i = 0; i < cases.length; i++) {
    for (let j = i + 1; j < cases.length; j++) {
      const [a, b] = [cases[i]!.bug, cases[j]!.bug];
      const same = hashes[i] === hashes[j];
      if (a === b && same) together++;
      if (a === b && !same) {
        split++;
        wrong.add(a);
        mistakes.add(`split  ${a}`);
      }
      if (a !== b && same) {
        mixed++;
        wrong.add(a).add(b);
        mistakes.add(`mixed  ${a}  with  ${b}`);
      }
    }
  }
  const bugs = new Set(cases.map((item) => item.bug)).size;
  const precision = together / (together + mixed || 1);
  const recall = together / (together + split || 1);
  return {
    bugs,
    events: cases.length,
    groups: new Set(hashes).size,
    perfect: bugs - wrong.size,
    precision,
    recall,
    f1: (2 * precision * recall) / (precision + recall || 1),
    mistakes: [...mistakes],
  };
}

const sha = (...parts: unknown[]): string => createHash("sha256").update(JSON.stringify(parts)).digest("hex");

/** Simple rules to compare with. */
const baselines: Record<string, (event: Event) => string> = {
  "type and message": (event) => sha(event.exceptions.at(-1)?.type, event.exceptions.at(-1)?.value ?? event.message?.text),
  "type and line of the crash": (event) => {
    const last = event.exceptions.at(-1);
    const frame = last?.frames.findLast((item) => item.inApp);
    return sha(last?.type, frame?.file, frame?.line, frame ? "" : (last?.value ?? event.message?.text));
  },
};

function variants(): Record<string, Options> {
  const result: Record<string, Options> = {};
  for (const depth of [1, 2, 3, Infinity]) result[`${depth === Infinity ? "all" : depth} frame${depth === 1 ? "" : "s"}`] = { ...defaults, depth, code: "never" };
  for (const depth of [1, 2]) result[`${depth} frame${depth === 1 ? "" : "s"} and the failing line`] = { ...defaults, depth, code: "always" };
  result["as chosen, last exception only"] = { ...defaults, chain: "outer" };
  result["as chosen, first cause only"] = { ...defaults, chain: "root" };
  return result;
}

if (import.meta.main) {
  for (const file of ["cases.txt", "unseen.txt"]) {
    if (!existsSync(new URL(file, import.meta.url))) continue;
    const cases = readCases(file);
    const chosen = score(cases, (event) => groupEvent(event).hash);
    console.log(`\neval/${file}: ${chosen.events} events of ${chosen.bugs} bugs\n`);
    console.log("rule                                 groups  right  precision  recall     F1");
    const row = (name: string, result: Score): void =>
      console.log(
        `${name.padEnd(37)}${String(result.groups).padStart(6)}${String(result.perfect).padStart(7)}${result.precision.toFixed(2).padStart(11)}${result.recall.toFixed(2).padStart(8)}${result.f1.toFixed(2).padStart(7)}`,
      );
    row("Faultline", chosen);
    for (const [name, group] of Object.entries(baselines)) row(name, score(cases, group));
    if (process.argv.includes("--variants")) {
      for (const [name, options] of Object.entries(variants())) row(name, score(cases, (event) => groupEvent(event, options).hash));
    }
    console.log(`\nMistakes of Faultline:\n${chosen.mistakes.map((mistake) => `  ${mistake}`).join("\n") || "  none"}`);
  }
}
