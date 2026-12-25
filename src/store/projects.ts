import { randomBytes } from "node:crypto";
import { defaultPrivacy, type PrivacySettings } from "../privacy/scrub.ts";
import type { Db } from "./db.ts";

export interface ProjectSettings extends PrivacySettings {
  retentionDays: number;
  /** Above this, the SDK is told to pause. */
  eventsPerMinute: number;
}

export const defaultSettings: ProjectSettings = { ...defaultPrivacy, retentionDays: 90, eventsPerMinute: 1000 };

export interface Project {
  id: number;
  slug: string;
  name: string;
  settings: ProjectSettings;
}

interface Row {
  id: number;
  slug: string;
  name: string;
  settings: string;
}

const toProject = (row: Row): Project => ({ ...row, settings: { ...defaultSettings, ...(JSON.parse(row.settings) as Partial<ProjectSettings>) } });

export function createProject(db: Db, name: string, settings: Partial<ProjectSettings> = {}, now = Date.now()): Project & { key: string } {
  return db.transaction(() => {
    const base = name.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "project";
    let slug = base;
    for (let i = 2; db.get("SELECT 1 FROM project WHERE slug = ?", slug); i++) slug = `${base}-${i}`;
    const { lastInsertRowid: id } = db.run("INSERT INTO project (slug, name, settings, created_at) VALUES (?, ?, ?, ?)", slug, name, JSON.stringify(settings), now);
    const key = createKey(db, id, now);
    return { ...findProject(db, id)!, key };
  });
}

/** A key only allows to send events, and is visible to everyone who opens a page that uses it. */
export function createKey(db: Db, project: number, now = Date.now()): string {
  const key = randomBytes(16).toString("hex");
  db.run("INSERT INTO project_key (key, project_id, created_at) VALUES (?, ?, ?)", key, project, now);
  return key;
}

export function findProject(db: Db, id: number): Project | undefined {
  const row = db.get<Row>("SELECT id, slug, name, settings FROM project WHERE id = ?", id);
  return row && toProject(row);
}

export function findProjectBySlug(db: Db, slug: string): Project | undefined {
  const row = db.get<Row>("SELECT id, slug, name, settings FROM project WHERE slug = ?", slug);
  return row && toProject(row);
}

export function findProjectByKey(db: Db, key: string): Project | undefined {
  const row = db.get<Row>(
    "SELECT project.id, slug, name, settings FROM project_key JOIN project ON project.id = project_id WHERE key = ? AND active = 1",
    key,
  );
  return row && toProject(row);
}

export function listProjects(db: Db): Project[] {
  return db.all<Row>("SELECT id, slug, name, settings FROM project ORDER BY name").map(toProject);
}

const DAY = 86_400_000;

export function countDropped(db: Db, project: number, reason: string, category: string, quantity: number, now = Date.now()): void {
  db.run(
    // The project may have been deleted in the meantime.
    `INSERT INTO dropped (project_id, day, reason, category, quantity) SELECT id, ?, ?, ?, ? FROM project WHERE id = ?
     ON CONFLICT DO UPDATE SET quantity = quantity + excluded.quantity`, Math.floor(now / DAY), reason.slice(0, 60), category.slice(0, 60), quantity, project,
  );
}
