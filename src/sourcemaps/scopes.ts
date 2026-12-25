import { parse, type Node } from "acorn";

/**
 * Knows which function each position of a script belongs to, and where that function gets its name.
 *
 * A source map only tells where a position comes from. For the crash in `t`, that is a line inside of `total`, not the
 * name "total". So this looks up where the name `t` is written in the built file, and the map leads from there to
 * the original name.
 */
export interface FunctionScope {
  start: number;
  end: number;
  /** The function around this one, or -1. */
  parent: number;
  name?: Name;
  /** The class or object a method belongs to. */
  owner?: Name;
}

export interface Name {
  text: string;
  /** From zero. */
  line: number;
  column: number;
}

export class Scopes {
  readonly #functions: FunctionScope[] = [];
  readonly #lines: number[] = [0];

  constructor(code: string) {
    for (let at = code.indexOf("\n"); at >= 0; at = code.indexOf("\n", at + 1)) this.#lines.push(at + 1);
    this.#collect(parseScript(code));
  }

  get bytes(): number {
    return this.#functions.length * 200 + this.#lines.length * 8;
  }

  /** The innermost function around a position that counts from zero. */
  find(line: number, column: number): FunctionScope | undefined {
    const start = this.#lines[line];
    if (start === undefined) return undefined;
    const offset = start + column;
    // The functions are sorted by where they begin. The last one that begins before the position either contains it, or
    // one of the functions around that one does.
    let low = 0;
    let high = this.#functions.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (this.#functions[middle]!.start <= offset) low = middle + 1;
      else high = middle;
    }
    let index = low - 1;
    while (index >= 0 && this.#functions[index]!.end <= offset) index = this.#functions[index]!.parent;
    return this.#functions[index];
  }

  #collect(program: Node): void {
    // A stack of our own, because generated code can be nested deeper than the engine's stack.
    const stack: { node: AnyNode; parent: number; name?: AnyNode; owner?: AnyNode }[] = [{ node: program as AnyNode, parent: -1 }];
    while (stack.length > 0) {
      const { node, parent, name, owner } = stack.pop()!;
      let inside = parent;
      if (/Function/.test(node.type)) {
        inside = this.#functions.length;
        const scope: FunctionScope = { start: node.start, end: node.end, parent };
        const ownName = this.#name(isNode(node.id) ? node.id : name);
        const ownOwner = this.#name(owner);
        if (ownName) scope.name = ownName;
        if (ownOwner) scope.owner = ownOwner;
        this.#functions.push(scope);
      }
      const children: { node: AnyNode; parent: number; name?: AnyNode; owner?: AnyNode }[] = [];
      for (const [key, value] of Object.entries(node)) {
        for (const child of Array.isArray(value) ? value : [value]) {
          if (!isNode(child)) continue;
          const entry: (typeof children)[number] = { node: child, parent: inside };
          if (/Function|Class/.test(child.type)) {
            const given = nameFor(node, key);
            if (given) entry.name = given;
          }
          if (/Class/.test(node.type) && key === "body") {
            // Passed on through the body to the methods.
            const own = isNode(node.id) ? node.id : name;
            if (own) entry.owner = own;
          }
          if (["ClassBody", "MethodDefinition", "PropertyDefinition"].includes(node.type) && owner) entry.owner = owner;
          children.push(entry);
        }
      }
      // In reverse, so that functions are found in the order in which they begin.
      children.sort((a, b) => b.node.start - a.node.start);
      stack.push(...children);
    }
    this.#functions.forEach((scope, index) => {
      if (index > 0 && scope.start < this.#functions[index - 1]!.start) throw new Error("functions are out of order");
    });
  }

  #name(node: AnyNode | undefined): Name | undefined {
    if (!node) return undefined;
    const text = node.type === "Literal" ? String(node.value) : String(node.name ?? "");
    if (!text) return undefined;
    let low = 0;
    let high = this.#lines.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (this.#lines[middle]! <= node.start) low = middle + 1;
      else high = middle;
    }
    return { text, line: low - 1, column: node.start - this.#lines[low - 1]! };
  }
}

interface AnyNode {
  type: string;
  start: number;
  end: number;
  [key: string]: unknown;
}

const isNode = (value: unknown): value is AnyNode =>
  typeof value === "object" && value !== null && typeof (value as AnyNode).type === "string" && typeof (value as AnyNode).start === "number";

/** `const total = () => ...`, `basket.total = function ...`, `{ total: ... }` and `total() {}` in a class. */
function nameFor(node: AnyNode, key: string): AnyNode | undefined {
  if (node.type === "VariableDeclarator" && key === "init") return identifier(node.id);
  if (node.type === "AssignmentExpression" && key === "right") {
    const left = node.left as AnyNode;
    return left.type === "MemberExpression" ? (left.computed ? undefined : identifier(left.property)) : identifier(left);
  }
  if (node.type === "AssignmentPattern" && key === "right") return identifier(node.left);
  if (["Property", "MethodDefinition", "PropertyDefinition"].includes(node.type) && key === "value" && !node.computed) {
    return isNode(node.key) ? node.key : undefined;
  }
  return undefined;
}

const identifier = (value: unknown): AnyNode | undefined => (isNode(value) && value.type === "Identifier" ? value : undefined);

function parseScript(code: string): Node {
  const options = { ecmaVersion: "latest", allowHashBang: true, allowReturnOutsideFunction: true } as const;
  try {
    return parse(code, { ...options, sourceType: "module" });
  } catch {
    // Old scripts may use words and constructs that modules do not allow.
    return parse(code, { ...options, sourceType: "script" });
  }
}
