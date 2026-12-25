/**
 * Replaces what differs between two occurrences of the same message, such as ids and times, by placeholders.
 *
 * The replacements run from the most to the least specific, because a date is also a row of numbers. Like
 * everything that reads messages, the expressions never backtrack more than linearly.
 */
const RULES: [RegExp, string | ((all: string, ...groups: string[]) => string)][] = [
  [/\b[a-z][a-z0-9+.-]{1,20}:\/\/[^\s"'<>)\]]+/gi, "<url>"],
  [/[\w.+-]{1,64}@[\w-]{1,63}(?:\.[\w-]{1,63})+/g, "<email>"],
  [/\b[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\b/gi, "<uuid>"],
  [/\b\d{4}-\d\d-\d\d(?:[T ]\d\d:\d\d(?::\d\d(?:[.,]\d{1,9})?)?(?:Z|[+-]\d\d:?\d\d)?)?/g, "<date>"],
  [/\b\d\d:\d\d:\d\d(?:[.,]\d{1,9})?\b/g, "<time>"],
  [/\b\d{1,3}(?:\.\d{1,3}){3}(?::\d{1,5})?\b/g, "<ip>"],
  [/(?<![\w:])(?:[0-9a-f]{1,4}:){2,7}(?::|[0-9a-f]{1,4})(?::?[0-9a-f]{1,4}){0,6}/gi, "<ip>"],
  [/\b0x[0-9a-f]+\b/gi, "<hex>"],
  // "column 'price'" names a part of the program, "user 'ann'" is a value.
  [
    /(\b(?:reading|setting|property|properties|attribute|column|table|relation|constraint|index|module|named|function|method|variable|field|parameter|argument|option|type|class|import|command|template|view)\s)?(?:"([^"\n]{0,200})"|'([^'\n]{0,200})'|`([^`\n]{0,200})`)/gi,
    (all, before) => (before && /^[A-Za-z_$][\w$.-]*$/.test(all.slice(before.length + 1, -1)) ? all : `${before ?? ""}<text>`),
  ],
  [/(?<![\w<>])(?:\.{0,2}\/|[A-Z]:\\)[\w.@~+-]+(?:[/\\][\w.@~+-]*)+/g, "<path>"],
  // Two failures with status 404 and 500 have different reasons.
  [/(\b(?:status|code|http|errno|sqlstate|exit)(?: code)?\W{1,3})(\d{1,5})\b/gi, (_all, before, number) => `${before}${spell(number)}`],
  [/(?<![\w.])[+-]?\d+(?:[.,]\d+)*(?:e[+-]?\d+)?(?:\s?(?:ms|µs|us|ns|s|sec|min|h|kb|mb|gb|kib|mib|gib|bytes|%|px))?(?![\w])/gi, "<number>"],
  // Ids that mix letters and digits: "ord_8Fk2Lq", "4f2a91c".
  [
    /(?<![\w<])(?=[\w-]*\d[\w-]*)(?:[A-Za-z]{1,12}[_-])?[A-Za-z0-9]{5,64}(?![\w>])/g, 
    // "base64" and "sha256" are words.
    (all) => ((all.match(/\d/g)?.length ?? 0) >= 2 && !/^[A-Za-z]+\d{1,3}$/.test(all) ? "<id>" : all),
  ],
  [/(?<=[#_-])\d+\b/g, "<number>"],
];

// Private digits, so that a number that has to stay is not taken for one that changes.
const spell = (digits: string): string => [...digits].map((digit) => String.fromCharCode(0xe000 + Number(digit))).join("");
const unspell = (text: string): string => text.replace(/[\ue000-\ue009]/g, (digit) => String(digit.charCodeAt(0) - 0xe000));

export function parameterize(message: string): string {
  // The first line says what happened. Further lines are usually data, such as a query or an answer.
  let text = (message.split("\n").find((line) => line.trim() !== "") ?? "").trim().slice(0, 500);
  for (const [pattern, replacement] of RULES) {
    text = typeof replacement === "string" ? text.replace(pattern, replacement) : text.replace(pattern, replacement);
  }
  return unspell(text).replace(/\s+/g, " ");
}
