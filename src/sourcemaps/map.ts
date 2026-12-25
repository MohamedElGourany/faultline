import { isObject } from "../protocol/envelope.ts";
import { Mappings, SourceMapError, type Position } from "./mappings.ts";

export interface Original {
  /** Index into the sources. */
  source: number;
  file: string;
  /** From zero. */
  line: number;
  column: number;
  name?: string;
  /** Whether the build marked the file as not written by the team, such as a framework. */
  ignored: boolean;
  /** Where the mapped piece begins in the built file. */
  start: number;
}

/** A source map, ready for lookups. Reads plain maps and index maps, which consist of sections. */
export class SourceMap {
  readonly #mappings = new Mappings();
  readonly #sources: string[] = [];
  readonly #contents: (string | undefined)[] = [];
  readonly #names: string[] = [];
  readonly #ignored = new Set<number>();
  readonly #lines = new Map<number, string[]>();

  constructor(json: string) {
    let map: unknown;
    try {
      // Some servers put this in front so that the file cannot be used as a script.
      map = JSON.parse(json.replace(/^\)\]\}'[^\n]*\n/, ""));
    } catch {
      throw new SourceMapError("not valid JSON");
    }
    if (!isObject(map)) throw new SourceMapError("not a source map");
    if (Array.isArray(map.sections)) this.#addSections(map.sections);
    else this.#add(map);
    this.#mappings.finish();
  }

  #addSections(sections: unknown[]): void {
    const starts = sections.map((section) => {
      if (!isObject(section) || !isObject(section.offset) || !isObject(section.map)) throw new SourceMapError("invalid section");
      const { line, column } = section.offset;
      if (!isPosition(line) || !isPosition(column)) throw new SourceMapError("invalid section");
      return { line, column, map: section.map };
    });
    starts.forEach((section, index) => {
      const before = starts[index - 1];
      if (before && (before.line > section.line || (before.line === section.line && before.column > section.column))) {
        throw new SourceMapError("sections are out of order");
      }
      if (Array.isArray(section.map.sections)) throw new SourceMapError("sections within sections");
      this.#add(section.map, section, starts[index + 1]);
    });
  }

  #add(map: Record<string, unknown>, start = { line: 0, column: 0 }, end?: { line: number; column: number }): void {
    if (map.version !== 3) throw new SourceMapError("only version 3 is supported");
    if (typeof map.mappings !== "string" || !Array.isArray(map.sources)) throw new SourceMapError("mappings or sources are missing");
    const names = Array.isArray(map.names) ? map.names : [];
    const contents = Array.isArray(map.sourcesContent) ? map.sourcesContent : [];
    const ignored = map.ignoreList ?? map.x_google_ignoreList;
    const root = typeof map.sourceRoot === "string" && map.sourceRoot !== "" ? `${map.sourceRoot.replace(/\/$/, "")}/` : "";
    const source = this.#sources.length;

    this.#mappings.add(map.mappings, { line: start.line, column: start.column, source, name: this.#names.length }, end);
    map.sources.forEach((file: unknown, index) => {
      this.#sources.push(typeof file === "string" ? root + file : "");
      const content: unknown = contents[index];
      this.#contents.push(typeof content === "string" ? content : undefined);
    });
    for (const name of names) this.#names.push(typeof name === "string" ? name : "");
    if (Array.isArray(ignored)) for (const index of ignored) if (typeof index === "number") this.#ignored.add(source + index);
  }

  /** Roughly what the map takes in memory. */
  get bytes(): number {
    return this.#mappings.bytes + this.#contents.reduce((sum, content) => sum + (content?.length ?? 0), 0) * 2;
  }

  get segments(): number {
    return this.#mappings.size;
  }

  /** Finds the origin of a position in the built file. Both count from zero. */
  find(line: number, column: number): Original | undefined {
    const position = this.#mappings.find(line, column);
    if (!position) return undefined;
    const file = this.#sources[position.source];
    if (!file) return undefined;
    const name = this.#nameAt(position);
    return {
      source: position.source,
      file: cleanSource(file),
      line: position.line,
      column: position.column,
      ...(name && { name }),
      ignored: this.#ignored.has(position.source) || /(?:^|\/)node_modules\/|^webpack\/(?:runtime|bootstrap)/.test(cleanSource(file)),
      start: position.start,
    };
  }

  /** The reverse: where a piece of code, in a file whose name ends with `file`, is in the built file. */
  findBuilt(file: string, code: string): { line: number; column: number } | undefined {
    const source = this.#sources.findIndex((name) => name.endsWith(file));
    const line = this.#linesOf(source).findIndex((text) => text.includes(code));
    return line < 0 ? undefined : this.#mappings.findBuilt(source, line, this.#linesOf(source)[line]!.indexOf(code));
  }

  #nameAt(position: Position): string | undefined {
    if (position.name >= 0) return this.#names[position.name];
    // Tools leave out the name if it did not change. The original code has it.
    const rest = this.#linesOf(position.source)[position.line]?.slice(position.column);
    return rest && /^[\p{ID_Start}$_#][\p{ID_Continue}$]*/u.exec(rest)?.[0];
  }

  /** The original code around a position. */
  context(position: Original, lines: number): { before: string[]; code: string; after: string[] } | undefined {
    const all = this.#linesOf(position.source);
    const code = all[position.line];
    if (code === undefined) return undefined;
    return {
      before: all.slice(Math.max(0, position.line - lines), position.line).map(cut),
      code: cut(code),
      after: all.slice(position.line + 1, position.line + 1 + lines).map(cut),
    };
  }

  #linesOf(source: number): string[] {
    let lines = this.#lines.get(source);
    if (!lines) {
      lines = this.#contents[source]?.split(/\r\n|\n|\r/) ?? [];
      this.#lines.set(source, lines);
    }
    return lines;
  }
}

const isPosition = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const cut = (line: string): string => (line.length > 400 ? `${line.slice(0, 399)}…` : line);

/** "webpack://shop/./src/a.ts?1f2e" and "../../src/a.ts" are both src/a.ts to a reader. */
export function cleanSource(file: string): string {
  return file
    .replace(/^webpack:\/\/[^/]*\/|^(?:file|app|rollup):\/\/\/?/, "")
    .replace(/\?[\w-]*$/, "")
    .replace(/^(?:\.{1,2}\/)+/, "");
}
