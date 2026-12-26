import { platform, type DeletedRowTree } from "@cobblr/platform-contract";
import { sql, type Kysely } from "kysely";

type Signal = { entity_kind: string; entity_id: string; tier: string; due_on: string; last_emitted: string };

export function registerDeletedReminderHistory(): void {
  platform().deletedRecords.registerParticipant("core-recurrence.reminders", {
    snapshot: async (orgId, ref, snapshot) => {
      const db = (await platform().tenants.getDb(orgId)) as Kysely<unknown>;
      const exists = (await sql<{ name: string | null }>`select to_regclass('public.core_recurrence_overdue_signals')::text as name`.execute(db)).rows[0]?.name;
      if (!exists) return undefined;
      const kind = await platform().entities.baseKindOf(orgId, ref.kind);
      const module = kind.split(":")[0]!;
      const prefix = `${module.replace(/-/g, "_")}_`;
      const tree = snapshot?.related as DeletedRowTree | undefined;
      const refs = [{ ...ref, kind }, ...[...(tree?.rows ?? []), ...(tree?.cleared ?? [])].flatMap((r) => r.row.id && r.table.startsWith(prefix) ? [{ kind: `${module}:${r.table.slice(prefix.length).replace(/s$/, "")}`, id: String(r.row.id) }] : [])];
      const keys = sql.join(refs.map((r) => sql`(${r.kind}, ${r.id})`));
      const rows = (await sql<Signal>`select * from core_recurrence_overdue_signals where (entity_kind, entity_id::text) in (${keys})`.execute(db)).rows;
      return rows.length ? rows : undefined;
    },
    restore: async (orgId, _ref, image) => {
      const rows = image as Signal[];
      if (!rows.length) return;
      const refs = [...new Map(rows.map((row) => [`${row.entity_kind}:${row.entity_id}`, { kind: row.entity_kind, id: row.entity_id }])).values()];
      const live = new Set((await platform().entities.lookupMany(orgId, refs)).map((r) => `${r.kind}:${r.id}`));
      const kept = rows.filter((row) => live.has(`${row.entity_kind}:${row.entity_id}`));
      if (!kept.length) return;
      const db = (await platform().tenants.getDb(orgId)) as Kysely<unknown>;
      await sql`insert into core_recurrence_overdue_signals select * from jsonb_populate_recordset(null::core_recurrence_overdue_signals, ${JSON.stringify(kept)}::jsonb) on conflict do nothing`.execute(db);
    },
  });
}
