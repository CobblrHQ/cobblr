// A workspace's whole digifab database: every migration of this module on an in-process Postgres. For a test whose question is what
// the real tables, guards and indexes do; a test of one table's logic is cheaper on bed-test-db.ts.
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { Kysely, PostgresDialect } from "kysely";
import type { DigifabDB } from "../db.js";

const MIGRATIONS = fileURLToPath(new URL("../../migrations/", import.meta.url));

export async function workspaceTestDb() {
  const pg = new PGlite();
  const client = {
    async query(text: string, parameters: unknown[]) {
      const result = await pg.query(text, parameters);
      return { ...result, rowCount: result.affectedRows, command: text.trim().split(/\s+/)[0]!.toUpperCase() };
    },
    release() {}, on() {}, off() {},
  };
  const db = new Kysely<DigifabDB>({ dialect: new PostgresDialect({ pool: { connect: async () => client, end: async () => {} } as never }) });
  // pgcrypto only gave gen_random_uuid() before Postgres had its own.
  for (const f of readdirSync(MIGRATIONS).filter((n) => n.endsWith(".sql")).sort()) await pg.exec(readFileSync(MIGRATIONS + f, "utf8").replace(/^\s*create extension[^;]*;/gim, ""));
  return { db, pg, close: async () => { await db.destroy(); await pg.close(); } };
}
