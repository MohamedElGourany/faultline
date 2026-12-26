import type { Frame } from "../protocol/event.ts";

/**
 * What identifies a frame across releases: where the function lives and what it is called. Line numbers move with
 * every change to the file, so they never count.
 */
export interface FrameIdentity {
  key: string;
  /** The same for people. */
  label: string;
}

export type FrameVerdict = { use: true; identity: FrameIdentity } | { use: false; why: Reason; label: string };

export type Reason =
  | "library"
  | "minified"
  | "async"
  | "raises"
  | "repeated"
  | "beyond"
  | "unnamed";

export const REASONS: Record<Reason, string> = {
  library: "code from a library",
  minified: "minified, and names change with every build",
  async: "added by the runtime for asynchronous code",
  raises: "a helper that only raises the error",
  repeated: "the same calls again, from recursion",
  beyond: "further away from the crash",
  unnamed: "has neither a name nor a file",
};

export function identify(frame: Frame): FrameVerdict {
  const name = cleanFunction(frame.fn);
  const place = frame.module && !frame.built ? cleanModule(frame.module) : cleanFile(frame.file);
  const label = `${name ?? "anonymous function"} in ${place || "?"}`;
  if (/^(?:async )?Promise\.\w+ \(index \d+\)$|^<(?:listcomp|genexpr|dictcomp|setcomp)>$/.test(frame.fn) || /\$\$Lambda/.test(frame.fn)) {
    return { use: false, why: "async", label };
  }
  if (isMinified(frame, name)) return { use: false, why: "minified", label };
  if (name && raises(name)) return { use: false, why: "raises", label };
  if (!name && !place) return { use: false, why: "unnamed", label };

  // Without a name, the code of the line is the best way to tell two callbacks in a file apart.
  const code = name ? "" : (frame.code ?? "").replace(/\s+/g, "");
  return { use: true, identity: { key: `${place}\0${name ?? ""}\0${code}`, label } };
}

/** `invariant`, `assertPaid` or `raise_for_status` fail on behalf of their caller. */
function raises(name: string): boolean {
  const last = name.split(/[.:#]+/).at(-1) ?? name;
  return /^_{0,2}(?:assert|invariant|raise|throw|fail|abort|panic|must|ensure|unreachable|bail)(?:$|_|[A-Z])/.test(last);
}

function isMinified(frame: Frame, name: string | undefined): boolean {
  if (frame.built) return false;
  if (!/^https?:|^\/|^app:|\.[cm]?js(?:$|\?)/.test(frame.file)) return false;
  if (/[.-]min\.[cm]?js/.test(frame.file)) return true;
  if (!/\.[cm]?js(?:$|\?)/.test(frame.file)) return false;
  if ((frame.column ?? 0) > 250) return true;
  const short = name === undefined || name.split(".").every((part) => part.length <= 2);
  return short && cleanFile(frame.file).includes("*");
}

/** The same names come again and again, and cleaning them is most of the work of grouping. */
function remembered<T>(clean: (text: string) => T): (text: string) => T {
  const known = new Map<string, T>();
  return (text) => {
    if (known.has(text)) return known.get(text)!;
    const result = clean(text);
    // Names come from outside, so this needs an end.
    if (known.size > 20_000) known.clear();
    known.set(text, result);
    return result;
  };
}

export const cleanFunction = remembered((fn: string): string | undefined => {
  let name = fn
    .trim()
    .replace(/^(?:async |new |bound |function )+/, "")
    .replace(/ \[as [^\]]*\]$/, "")
    .replace(/\(.*\)$/, "")
    // C#: the compiler moves lambdas and async methods into classes of its own.
    .replace(/<(\w+)>[bd]__\d+(?:_\d+)?(?:\.MoveNext)?/, "$1")
    // Java, Go, PHP and JavaScript bundlers number what they generate.
    .replace(/\blambda\$(\w+)\$\d+/, "$1")
    .replace(/(?:\.func\d+(?:\.\d+)*)+$/, "")
    .replace(/\{closure.*\}$/, "")
    .replace(/\[\.\.\.\]/g, "")
    .replace(/(?:\$\d+)+(?=\.|$)/g, "")
    .replace(/^(?:Object|Module|exports|module\.exports|globalThis|window|self|global|Function)\./, "")
    .trim();
  name = name.replace(/[.\\:]+$/, "");
  if (name === "" || /(?:^|\.)(?:\?|<?anonymous>?|<lambda>|<unknown>|unknown|eval)$/i.test(name)) return undefined;
  return name;
});

function cleanModule(module: string): string {
  return module.replace(/\$\$(?:EnhancerBy|FastClassBy|Lambda).*$/, "").replace(/\$\d+$/, "");
}

export const cleanFile = remembered((file: string): string =>
  file
    .replace(/[?#].*$/, "")
    .replaceAll("\\", "/")
    .replace(/^webpack-internal:\/\/\/(?:\([\w-]+\)\/)?|^webpack:\/\/[^/]*\/|^[a-z][a-z0-9+.-]*:\/\/[^/]*\//i, "")
    .replace(/^[A-Z]:\//, "/")
    // Where a library is installed depends on the machine and the version of the language.
    .replace(/^.*\/(?:site-packages|dist-packages|node_modules)\//, "")
    .replace(/(^|\/)(?:\.{1,2}\/)+/g, "$1")
    .split("/")
    .map((part) => part.split(/([.\-_@~])/).map((token) => (isGenerated(token) ? "*" : token)).join(""))
    .join("/")
    // "app-1.4.2" and "app-1.4.3", "releases/20261201"
    .replace(/(?<=^|[/\-_@])v?\d+(?:\.\d+)+(?=$|[/\-_])|(?<=^|\/)\d{6,}(?=\/)/g, "*"),
);

/** Content hashes in names such as `main.8f3a2b1c.js`, `index-BdF3x9aZ.js` and `chunk-5KXABQZT.js`. */
function isGenerated(token: string): boolean {
  if (token.length < 8 || token.length > 64 || !/^[A-Za-z0-9]+$/.test(token)) return false;
  if (/^[0-9a-f]+$/.test(token)) return /\d/.test(token);
  const upper = token.replace(/[^A-Z]/g, "").length;
  if (/\d/.test(token)) return token.length <= 24 && (upper > 0 || /\d.*[a-z].*\d/.test(token));
  return token.length <= 12 && upper >= 3;
}

/**
 * A program that calls itself without end crashes at a random depth and at a random point of the circle.
 * This keeps one round of each circle, beginning with its smallest name, so that all such stacks are equal.
 */
export function withoutRepeats(keys: readonly string[]): number[] {
  let kept = keys.map((_, index) => index);
  for (let size = 1; size <= 8; size++) {
    const next: number[] = [];
    let at = 0;
    while (at < kept.length) {
      let end = at + size;
      while (end < kept.length && keys[kept[end]!] === keys[kept[end - size]!]) end++;
      const rounds = (end - at) / size;
      // Twice is a function that calls itself once. That can be deliberate and always happens the same way.
      if (rounds >= 3) {
        const circle = kept.slice(at, at + size);
        const first = circle.reduce((best, _, index) => (keys[circle[index]!]! < keys[circle[best]!]! ? index : best), 0);
        next.push(...circle.slice(first), ...circle.slice(0, first));
        at = end;
      } else {
        next.push(kept[at]!);
        at++;
      }
    }
    kept = next;
  }
  return kept;
}
