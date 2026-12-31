// A workspace database for the camera feed's tests: the real failure-detection and camera migrations on an
// in-process Postgres, with the few other tables they touch.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { Kysely, PostgresDialect } from "kysely";
import type { DigifabDB } from "../db.js";

function migration(name: string): string {
  return readFileSync(fileURLToPath(new URL(`../../migrations/${name}`, import.meta.url)), "utf8");
}

export async function cameraTestDb(onQuery?: (query: string) => void) {
  const pg = new PGlite();
  const client = {
    async query(text: string, parameters: unknown[]) {
      onQuery?.(text);
      const result = await pg.query(text, parameters);
      return { ...result, rowCount: result.affectedRows, command: text.trim().split(/\s+/)[0]!.toUpperCase() };
    },
    release() {}, on() {}, off() {},
  };
  const db = new Kysely<DigifabDB>({ dialect: new PostgresDialect({ pool: { connect: async () => client, end: async () => {} } as never }) });
  await pg.exec(`
    create table digifab_device_links (connection_id text not null, remote_device_id text not null, machine_id text not null, primary key (connection_id, remote_device_id));
    create table digifab_device_settings (connection_id text not null, remote_device_id text not null, camera_url text, snapshot_relay boolean not null default false, updated_at timestamptz not null default now(), primary key (connection_id, remote_device_id));
    create table digifab_device_attention (connection_id text not null, remote_device_id text not null, job_id uuid, reason text not null, note text, created_at timestamptz not null default now(), primary key (connection_id, remote_device_id));
    create table digifab_jobs (id uuid primary key default gen_random_uuid(), connection_id text, target_device text, status text, remote_job_id text, file_ref text, updated_at timestamptz not null default now());
    create table digifab_detectors (id uuid primary key default gen_random_uuid(), key text, label text, base_url text, config jsonb not null default '{}', enabled boolean not null default true, service_connection_id text);
  `);
  for (const m of ["0020_print_rules.sql", "0021_print_rule_hooks.sql", "0034_print_rule_fired_events.sql", "0123_print_rule_picture_error.sql", "0154_late_rule_posts.sql"]) await pg.exec(migration(m));
  await pg.exec(migration("0014_bambu_status.sql"));
  await pg.exec(migration("0028_fleet_device_cache.sql"));
  await pg.exec(migration("0031_failure_detection.sql"));
  await pg.exec(migration("0116_failure_watch_tripped.sql"));
  await pg.exec(migration("0125_failure_watch_recent.sql"));
  await pg.exec(migration("0130_job_idle_since.sql"));
  await pg.exec(migration("0101_printer_cameras.sql"));
  await pg.exec(migration("0124_camera_access_ask.sql"));
  await pg.exec(migration("0126_printer_reported_address.sql"));
  await pg.exec(migration("0013_device_snapshots.sql"));
  await pg.exec(migration("0157_camera_last_picture.sql"));
  await pg.exec(migration("0111_bed_state.sql"));
  await pg.exec("ALTER TABLE digifab_bed_state ADD COLUMN IF NOT EXISTS person_confirmed_at timestamptz");
  await pg.exec(migration("0158_outside_watchers.sql"));
  return { db, pg, close: async () => { await db.destroy(); await pg.close(); } };
}
