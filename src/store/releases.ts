import type { Db } from "./db.ts";

export interface Release {
  id: number;
  version: string;
  first_seen: number;
}

interface Version {
  name: string;
  numbers: number[];
  pre: string[];
}

/** Reads "shop@1.4.0-beta.2+77", "v1.4" and "1.4.0". Other names, such as commit hashes, have no order. */
export function parseVersion(text: string): Version | undefined {
  const match = /^(?:(.+)@)?v?(\d{1,9}(?:\.\d{1,9}){1,3})(?:-([\w.-]+))?(?:\+[\w.-]+)?$/i.exec(text.trim());
  if (!match) return undefined;
  return { name: match[1] ?? "", numbers: match[2]!.split(".").map(Number), pre: match[3]?.split(".") ?? [] };
}

/** Whether `a` was made after `b`: by version number if both have one, and otherwise by which was seen first. */
export function isAfter(a: Release, b: Release): boolean {
  if (a.id === b.id) return false;
  const [x, y] = [parseVersion(a.version), parseVersion(b.version)];
  const order = x && y && x.name === y.name ? compareVersions(x, y) : 0;
  return order !== 0 ? order > 0 : a.first_seen > b.first_seen || (a.first_seen === b.first_seen && a.id > b.id);
}

/** The precedence of semantic versioning. A pre-release comes before its release. */
function compareVersions(a: Version, b: Version): number {
  for (let i = 0; i < 4; i++) {
    const difference = (a.numbers[i] ?? 0) - (b.numbers[i] ?? 0);
    if (difference !== 0) return difference;
  }
  if (a.pre.length === 0 || b.pre.length === 0) return b.pre.length - a.pre.length;
  for (let i = 0; i < Math.max(a.pre.length, b.pre.length); i++) {
    const [x, y] = [a.pre[i], b.pre[i]];
    if (x === undefined || y === undefined) return x === undefined ? -1 : 1;
    if (x === y) continue;
    const [m, n] = [/^\d+$/.test(x), /^\d+$/.test(y)];
    if (m && n) return Number(x) - Number(y);
    if (m !== n) return m ? -1 : 1;
    return x < y ? -1 : 1;
  }
  return 0;
}

export function listReleases(db: Db, project: number): Release[] {
  return db.all<Release>("SELECT id, version, first_seen FROM release WHERE project_id = ? ORDER BY first_seen, id", project);
}

export function latestRelease(db: Db, project: number): Release | undefined {
  let latest: Release | undefined;
  for (const release of listReleases(db, project)) if (!latest || isAfter(release, latest)) latest = release;
  return latest;
}

export function findRelease(db: Db, id: number): Release | undefined {
  return db.get<Release>("SELECT id, version, first_seen FROM release WHERE id = ?", id);
}
