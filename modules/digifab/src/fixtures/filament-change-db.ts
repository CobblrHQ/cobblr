// A workspace database for the guided filament change: the slot-question one, with the printer's last report, the
// real migration of the change itself, and the two tables it reads (a printer's settings, the queued jobs).
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { slotQuestionTestDb } from "./slot-questions-db.js";

// BOOT-READ-OK: a test fixture reads its migration file when the test asks for a database
const migration = (name: string) => readFileSync(fileURLToPath(new URL(`../../migrations/${name}`, import.meta.url)), "utf8");

export async function filamentChangeTestDb() {
  const made = await slotQuestionTestDb();
  await made.pg.exec(`
    alter table digifab_device_links add column created_at timestamptz not null default now();
    create table digifab_device_settings (connection_id text not null, remote_device_id text not null, camera_url text, grid_x integer, grid_y integer, sort_order integer, hour_rate numeric, hour_rate_currency text, timelapse boolean, camera_watch boolean, updated_at timestamptz not null default now(), primary key (connection_id, remote_device_id));
    create table digifab_jobs (id uuid primary key default gen_random_uuid(), connection_id text, target_device text, status text, material_type text, priority integer not null default 0, created_at timestamptz not null default now());
  `);
  for (const m of ["0014_bambu_status.sql", "0017_bambu_raw_capture.sql", "0156_filament_changes.sql"]) await made.pg.exec(migration(m));
  return made;
}
