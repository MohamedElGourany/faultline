import { createHash } from "node:crypto";
import { isObject } from "../protocol/envelope.ts";
import { normalizeDebugId } from "../protocol/event.ts";

const COMMENT = /\n?\/\/[#@] debugId=([0-9a-fA-F-]{32,36})\s*(?=\n|$)/;

export interface Injected {
  debugId: string;
  script: string;
  map: string;
}

/** The debug id that a script or its map already carries, from this tool or from another one. */
export function readDebugId(script: string, map: string): string | undefined {
  let inMap: unknown;
  try {
    const json: unknown = JSON.parse(map);
    if (isObject(json)) inMap = json.debugId ?? json.debug_id;
  } catch {
    // Reported when the map is read.
  }
  return normalizeDebugId(COMMENT.exec(script.slice(-2000))?.[1]) ?? normalizeDebugId(inMap);
}

/**
 * Gives a script an id that its errors carry, and writes the same id into the map. The two then find each other
 * whatever the address of the script is and whatever the release is called.
 *
 * The snippet leaves the stack of an error made in this file where the SDK looks for it. It stands in a line of its
 * own, so that the map only has to be moved down by one line.
 */
export function injectDebugId(script: string, map: string): Injected {
  const existing = readDebugId(script, map);
  if (existing) return { debugId: existing, script, map };

  // Made from the content, so that the same build gets the same id again.
  const debugId = normalizeDebugId(createHash("sha256").update(script).update("\0").update(map).digest("hex").slice(0, 32))!;
  const snippet = `!function(){try{var g=globalThis,s=new g.Error().stack;s&&((g._sentryDebugIds=g._sentryDebugIds||{})[s]="${debugId}")}catch(e){}}();`;

  const [, shebang = "", rest = ""] = /^(#![^\n]*\n)?([\s\S]*)$/.exec(script) ?? [];
  // "use strict" only works as the first statement, so it has to stand in front of the snippet as well.
  const strict = /^(?:\s|\/\*[\s\S]*?\*\/|\/\/[^\n]*\n)*(["'])use strict\1/.test(rest) ? '"use strict";' : "";
  const parsed = JSON.parse(map) as Record<string, unknown>;
  if (Array.isArray(parsed.sections)) {
    parsed.sections = parsed.sections.map((section: { offset: { line: number; column: number } }) => ({
      ...section,
      offset: { ...section.offset, line: section.offset.line + 1 },
    }));
  } else {
    parsed.mappings = `;${String(parsed.mappings)}`;
  }
  parsed.debugId = debugId;
  return {
    debugId,
    script: `${shebang}${strict}${snippet}\n${rest.replace(/\n*$/, "\n")}//# debugId=${debugId}\n`,
    map: JSON.stringify(parsed),
  };
}
