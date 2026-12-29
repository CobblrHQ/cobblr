import { readFileSync } from "node:fs";

/** The platform storage that a module-only migration fixture also needs. */
export async function installTestEventStorage(db: { exec(query: string): Promise<unknown> }): Promise<void> {
  await db.exec("create table if not exists platform_local (key text primary key, value jsonb not null, updated_at timestamptz not null default now())");
  await db.exec(readFileSync(new URL("../../../modules/core-activity-log/migrations/0002_producer_events.sql", import.meta.url), "utf8"));
}
