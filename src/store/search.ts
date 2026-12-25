/**
 * The search language of the issue list: words, `key:value` pairs, and "!" in front of a pair to turn it around. Every
 * part has to be true. The result is a condition for a query on `issue`, with all values as parameters.
 *
 * An issue has a tag if any of its events has it. So `release:1.2 browser:"Safari 18"` finds issues that occurred in 1.2 and
 * occurred in Safari, not necessarily both at once.
 */
export interface Condition {
  sql: string;
  values: (string | number)[];
}

export class SearchError extends Error {}

export interface Token {
  key?: string;
  value: string;
  not: boolean;
}

export function tokenize(text: string): Token[] {
  const tokens: Token[] = [];
  for (const match of text.matchAll(/([!-]?)(?:([\w.-]+):)?(?:"((?:[^"\\]|\\.)*)"|(\S*))/g)) {
    const [, not, key, quoted, plain] = match;
    const value = quoted !== undefined ? quoted.replace(/\\(.)/g, "$1") : (plain ?? "");
    if (key) tokens.push({ key: key.toLowerCase(), value, not: not !== "" });
    // In front of a word, these are part of it.
    else if (value || not) tokens.push({ value: (not ?? "") + value, not: false });
  }
  return tokens;
}

const IS: Record<string, string> = {
  open: "issue.status = 'open'",
  unresolved: "issue.status = 'open'",
  resolved: "issue.status = 'resolved'",
  ignored: "issue.status = 'ignored'",
  assigned: "issue.assignee IS NOT NULL",
  unassigned: "issue.assignee IS NULL",
  regressed: "(issue.regressed_at IS NOT NULL AND issue.status = 'open')",
};

const MINUTES: Record<string, number> = { m: 1, h: 60, d: 1440, w: 10_080 };

/** Tags in which a part of the value is enough, because nobody types a whole address. */
const PARTIAL = new Set(["url", "transaction", "server"]);

const like = (value: string): string => value.replace(/[\\%_]/g, "\\$&").replaceAll("*", "%");

export function parseSearch(text: string, context: { user: number; now: number }): Condition {
  const parts: string[] = [];
  const values: (string | number)[] = [];
  const tag = (condition: string): string =>
    `EXISTS (SELECT 1 FROM grouping JOIN grouping_tag tag ON tag.grouping_id = grouping.id WHERE grouping.issue_id = issue.id AND ${condition})`;

  for (const { key, value, not } of tokenize(text.slice(0, 1000)).slice(0, 30)) {
    let sql: string;
    if (key === undefined) {
      sql = `(issue.title LIKE ? ESCAPE '\\' OR issue.detail LIKE ? ESCAPE '\\' OR issue.place LIKE ? ESCAPE '\\')`;
      const pattern = `%${like(value)}%`;
      values.push(pattern, pattern, pattern);
    } else if (value === "") {
      throw new SearchError(`Write something after "${key}:".`);
    } else if (key === "is") {
      const known = IS[value.toLowerCase()];
      if (!known) throw new SearchError(`"is:${value}" is not known. There are ${Object.keys(IS).map((name) => `is:${name}`).join(", ")}.`);
      sql = known;
    } else if (key === "assigned") {
      if (value === "me") {
        sql = "issue.assignee IS ?";
        values.push(context.user);
      } else if (value === "none") sql = "issue.assignee IS NULL";
      else {
        sql = "issue.assignee IN (SELECT id FROM user WHERE email LIKE ? ESCAPE '\\' OR name LIKE ? ESCAPE '\\')";
        values.push(`${like(value)}%`, `${like(value)}%`);
      }
    } else if (key === "release" || key === "first-release") {
      // "1.2" finds "1.2", "shop@1.2" and "1.2.7", but not "1.20".
      const pattern = like(value);
      const matches = (column: string): string => {
        values.push(pattern, `%@${pattern}`, `${pattern}.%`, `%@${pattern}.%`);
        return `(${Array(4).fill(`${column} LIKE ? ESCAPE '\\'`).join(" OR ")})`;
      };
      sql = key === "release" ? tag(`tag.key = 'release' AND ${matches("tag.value")}`) : `issue.first_release IN (SELECT id FROM release WHERE ${matches("version")})`;
    } else if (key === "user") {
      sql = "EXISTS (SELECT 1 FROM grouping JOIN grouping_user person ON person.grouping_id = grouping.id WHERE grouping.issue_id = issue.id AND person.who LIKE ? ESCAPE '\\')";
      values.push(like(value));
    } else if (key === "has") {
      sql = tag("tag.key = ?");
      values.push(value);
    } else if (key === "events" || key === "users") {
      const [, operator, number] = /^(>=|<=|>|<|)(\d{1,12})$/.exec(value) ?? [];
      if (number === undefined) throw new SearchError(`"${key}:" needs a number, such as ${key}:>100.`);
      sql = `issue.${key} ${operator || "="} ?`;
      values.push(Number(number));
    } else if (key === "seen" || key === "age") {
      const [, operator, number, unit] = /^([<>]?)(\d{1,5})([mhdw])$/.exec(value) ?? [];
      if (number === undefined) throw new SearchError(`"${key}:" needs a time, such as ${key}:<24h.`);
      // "seen:<24h" is less than 24 hours ago, so after that moment.
      sql = `issue.${key === "seen" ? "last_seen" : "first_seen"} ${operator === ">" ? "<" : ">"} ?`;
      values.push(context.now - Number(number) * MINUTES[unit!]! * 60_000);
    } else {
      sql = tag("tag.key = ? AND tag.value LIKE ? ESCAPE '\\'");
      values.push(key, PARTIAL.has(key) ? `%${like(value)}%` : like(value));
    }
    parts.push(not ? `NOT ${sql}` : sql);
  }
  return { sql: parts.length > 0 ? parts.join(" AND ") : "1", values };
}
