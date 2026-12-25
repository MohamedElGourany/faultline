/**
 * Decodes the `mappings` of a source map (ECMA-426).
 *
 * The text is a list of lines, separated by ";", of segments, separated by ",". Each segment has one, four or five
 * numbers in base 64 with variable length (VLQ), and nearly all are the difference to the segment before. So nothing can
 * be looked up without reading everything in front of it. That is done once, into flat arrays in which a position
 * is found by binary search.
 */
export class SourceMapError extends Error {
  override readonly name = "SourceMapError";
}

const DIGITS = new Int8Array(128).fill(-1);
for (const [value, char] of [..."ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"].entries()) {
  DIGITS[char.charCodeAt(0)] = value;
}
const COMMA = 44;
const SEMICOLON = 59;

export interface Position {
  /** Index into the sources of the map. */
  source: number;
  line: number;
  column: number;
  /** Index into the names of the map, or -1. */
  name: number;
  /** Where the segment begins in the built file. */
  start: number;
}

/** All segments in the order of the built file. Lines and columns count from zero. */
export class Mappings {
  // Per segment: column in the built file, source, line, column, name. Side by side, because a lookup needs them all.
  #data = new Int32Array(5 * 1024);
  #count = 0;
  /** The first segment of each line. */
  #lines: number[] = [0];
  #last = -1;
  #sorted = true;

  get size(): number {
    return this.#count;
  }

  get bytes(): number {
    return this.#data.byteLength + this.#lines.length * 8;
  }

  /**
   * Adds the mappings of one map. For the sections of an index map, `line` and `column` say where the section begins,
   * and `source` and `name` how many sources and names came before.
   */
  add(text: string, offset = { line: 0, column: 0, source: 0, name: 0 }, end?: { line: number; column: number }): void {
    let line = offset.line;
    let column = offset.column;
    let source = 0;
    let originalLine = 0;
    let originalColumn = 0;
    let name = 0;
    let at = 0;
    const field = [0, 0, 0, 0, 0];

    while (at < text.length) {
      const char = text.charCodeAt(at);
      if (char === SEMICOLON) {
        line++;
        column = 0;
        at++;
        continue;
      }
      if (char === COMMA) {
        at++;
        continue;
      }

      let fields = 0;
      while (at < text.length) {
        const next = text.charCodeAt(at);
        if (next === COMMA || next === SEMICOLON) break;
        if (fields === 5) throw new SourceMapError("a segment has more than five numbers");
        let value = 0;
        let shift = 0;
        for (;;) {
          const code = at < text.length ? text.charCodeAt(at) : 128;
          const digit = code < 128 ? DIGITS[code]! : -1;
          if (digit < 0) throw new SourceMapError(`unexpected character at ${at}`);
          at++;
          value += (digit & 31) * 2 ** shift;
          if ((digit & 32) === 0) break;
          shift += 5;
          if (shift > 30) throw new SourceMapError(`a number is too large at ${at}`);
        }
        // The lowest bit is the sign.
        field[fields++] = value % 2 === 1 ? -Math.floor(value / 2) : value / 2;
      }

      column += field[0]!;
      if (fields === 2 || fields === 3) throw new SourceMapError("a segment has two or three numbers");
      if (fields >= 4) {
        source += field[1]!;
        originalLine += field[2]!;
        originalColumn += field[3]!;
        if (fields === 5) name += field[4]!;
      }
      // A section ends where the next one begins, whatever it says about the time after.
      if (end && (line > end.line || (line === end.line && column >= end.column))) return;
      const valid = fields >= 4 && source >= 0 && originalLine >= 0 && originalColumn >= 0;
      this.#push(line, column, valid ? source + offset.source : -1, originalLine, originalColumn, fields === 5 && name >= 0 ? name + offset.name : -1);
    }
  }

  #push(line: number, column: number, source: number, originalLine: number, originalColumn: number, name: number): void {
    if (line > 10_000_000) throw new SourceMapError("too many lines");
    while (this.#lines.length <= line) {
      this.#lines.push(this.#count);
      this.#last = -1;
    }
    if (column < this.#last) this.#sorted = false;
    this.#last = column;

    const at = this.#count++ * 5;
    if (at === this.#data.length) {
      const larger = new Int32Array(this.#data.length * 2);
      larger.set(this.#data);
      this.#data = larger;
    }
    this.#data[at] = column;
    this.#data[at + 1] = source;
    this.#data[at + 2] = originalLine;
    this.#data[at + 3] = originalColumn;
    this.#data[at + 4] = name;
  }

  /** Call once after the last `add`. */
  finish(): this {
    this.#lines.push(this.#count);
    this.#data = this.#data.slice(0, this.#count * 5);
    // Tools write segments in order, but the format does not promise it.
    if (!this.#sorted) this.#sort();
    return this;
  }

  #sort(): void {
    for (let line = 0; line + 1 < this.#lines.length; line++) {
      const [from, to] = [this.#lines[line]!, this.#lines[line + 1]!];
      const segments = Array.from({ length: to - from }, (_, index) => this.#data.slice((from + index) * 5, (from + index + 1) * 5));
      segments.sort((a, b) => a[0]! - b[0]!);
      segments.forEach((segment, index) => this.#data.set(segment, (from + index) * 5));
    }
  }

  /** The segment that covers a position: the last one in the same line that does not begin after it. */
  find(line: number, column: number): Position | undefined {
    if (line < 0 || line + 1 >= this.#lines.length) return undefined;
    const first = this.#lines[line]!;
    let low = first;
    let high = this.#lines[line + 1]!;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (this.#data[middle * 5]! <= column) low = middle + 1;
      else high = middle;
    }
    return low === first ? undefined : this.#read(low - 1);
  }

  /** Where a piece of a source ended up in the built file: the segment that begins closest after a position in it. */
  findBuilt(source: number, originalLine: number, originalColumn: number): { line: number; column: number } | undefined {
    let best: { line: number; column: number } | undefined;
    let bestColumn = Infinity;
    for (let index = 0, line = 0; index < this.#count; index++) {
      while (this.#lines[line + 1]! <= index) line++;
      const at = index * 5;
      const column = this.#data[at + 3]!;
      if (this.#data[at + 1] === source && this.#data[at + 2] === originalLine && column >= originalColumn && column < bestColumn) {
        best = { line, column: this.#data[at]! };
        bestColumn = column;
      }
    }
    return best;
  }

  #read(index: number): Position | undefined {
    const at = index * 5;
    const source = this.#data[at + 1]!;
    if (source < 0) return undefined;
    return { start: this.#data[at]!, source, line: this.#data[at + 2]!, column: this.#data[at + 3]!, name: this.#data[at + 4]! };
  }
}
