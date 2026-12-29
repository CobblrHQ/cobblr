// A workspace database for the slot-question tests: the real tray-readings and slot-question migrations on an
// in-process Postgres, with the two other tables they read (a printer's device link and its slot count).
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { Kysely, PostgresDialect } from "kysely";
import type { DigifabDB } from "../db.js";

// BOOT-READ-OK: a test fixture reads its migration file when the test asks for a database
const migration = (name: string) => readFileSync(fileURLToPath(new URL(`../../migrations/${name}`, import.meta.url)), "utf8");

export async function slotQuestionTestDb() {
  const pg = new PGlite();
  const client = {
    async query(text: string, parameters: unknown[]) {
      const result = await pg.query(text, parameters);
      return { ...result, rowCount: result.affectedRows, command: text.trim().split(/\s+/)[0]!.toUpperCase() };
    },
    release() {}, on() {}, off() {},
  };
  const db = new Kysely<DigifabDB>({ dialect: new PostgresDialect({ pool: { connect: async () => client, end: async () => {} } as never }) });
  await pg.exec("create table digifab_device_links (connection_id text not null, remote_device_id text not null, machine_id text, primary key (connection_id, remote_device_id)); create table digifab_machine_slots (machine_id text primary key, slots integer not null default 1, load_purge_g numeric, prime_line_g numeric, updated_at timestamptz not null default now());");
  for (const m of ["0016_observed_prints.sql", "0107_tray_readings.sql", "0122_slot_questions.sql", "0132_slot_readings_settle.sql", "0153_story_chains.sql"]) await pg.exec(migration(m));
  // 0155 also alters digifab_jobs, which this small database does not have.
  await pg.exec("alter table digifab_tray_readings add column source text");
  return { db, pg, close: async () => { await db.destroy(); await pg.close(); } };
}
