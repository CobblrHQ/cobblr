import { sql } from "kysely";
import { platform, type EntityRef, type DeletionSnapshot } from "@cobblr/platform-contract";
import { meta } from "../db/meta.js";
import { baseKindOf } from "./entities.js";

function refsIn(ref: EntityRef, snapshot?: DeletionSnapshot): EntityRef[] {
  const rows = (snapshot?.related as { rows?: Array<{ table: string; row: { id?: string } }> } | undefined)?.rows ?? [];
  return [ref, ...rows.flatMap((r) => {
    if (!r.row.id) return [];
    const module = ref.kind.split(":")[0]!;
    const name = r.table.replace(`${module.replace(/-/g, "_")}_`, "").replace(/s$/, "");
    return [{ kind: `${module}:${name}`, id: r.row.id }];
  })];
}

async function snapshotLinks(orgId: string, ref: EntityRef, snapshot?: DeletionSnapshot): Promise<Array<Record<string, unknown>>> {
  const ids = refsIn(ref, snapshot).map((r) => r.id);
  return (await sql<Record<string, unknown>>`select * from entity_pairings where org_id = ${orgId}
    and (source_id in (${sql.join(ids)}) or target_id in (${sql.join(ids)}))`.execute(meta)).rows;
}

export function registerDeletedRelations(): void {
  platform().deletedRecords.registerParticipant("platform.placements", {
    snapshot: async (orgId, ref, snapshot) => {
      const refs = refsIn({ ...ref, kind: await baseKindOf(orgId, ref.kind) }, snapshot);
      return platform().placement.snapshot({ orgId, refs });
    },
    purge: async (orgId, _ref, image) => {
      for (const row of image as Array<{ containee: EntityRef; container: EntityRef }>) {
        const current = await platform().placement.containerOf({ orgId, containee: row.containee });
        if (current?.kind === row.container.kind && current.id === row.container.id) await platform().placement.remove({ orgId, containee: row.containee });
      }
    },
    restore: async (orgId, _ref, image) => {
      for (const row of image as Array<{ containee: EntityRef; container: EntityRef; slot: string | null; position?: unknown }>) {
        if (await platform().placement.containerOf({ orgId, containee: row.containee })) continue;
        if (!await platform().entities.lookup(orgId, row.container.kind, row.container.id) || !await platform().entities.lookup(orgId, row.containee.kind, row.containee.id)) continue;
        await platform().placement.place({ orgId, ...row, position: row.position as never });
      }
    },
  });
  platform().deletedRecords.registerParticipant("platform.links", {
    snapshot: snapshotLinks,
    snapshotAfter: snapshotLinks,
    purge: async (orgId, _ref, image) => {
      const rows = image as Array<Record<string, unknown>>;
      if (rows.length) await sql`delete from entity_pairings where org_id = ${orgId} and id in (${sql.join(rows.map((r) => r.id))})`.execute(meta);
    },
    restore: async (orgId, _ref, image, after) => {
      const survived = new Set((after as Array<{ id: string }> | undefined)?.map((row) => row.id));
      const rows = (image as Array<Record<string, unknown>>).filter((row) => !survived.has(String(row.id))).map((row) => ({ ...row, org_id: orgId }));
      if (!rows.length) return;
      const columns = Object.keys(rows[0]!);
      const names = sql.join(columns.map((c) => sql.ref(c)));
      await sql`insert into entity_pairings (${names}) select ${names}
        from jsonb_populate_recordset(null::entity_pairings, ${JSON.stringify(rows)}::jsonb) on conflict do nothing`.execute(meta);
    },
  });
}
