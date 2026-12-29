// DONE WHEN: retained move receipts before the fix have no stranded references.
// BORN WITH: moveRecords rewrites every record-kind satellite on new moves.
import { registerHealPass } from "@cobblr/platform-contract/heal-pass";
import { meta } from "../db/meta.js";
import { getInstance } from "./instances.js";
import { getMover, healMovedRecordReferences } from "./move-records.js";

/** An issued undo records the reverse of a successful move, not a proposed move. */
export async function healRecordedMoves(orgId: string, since: Date): Promise<number> {
  const receipts = await meta.selectFrom("issued_undos").select(["args"])
    .where("org_id", "=", orgId).where("action_id", "=", "platform:move-records")
    .where("created_at", "<", since).execute();
  const records = new Map<string, { module: string; id: string; edges: Array<[string, string]> }>();
  for (const receipt of receipts) {
    if (!receipt.args || typeof receipt.args !== "object" || Array.isArray(receipt.args)) continue;
    const args = receipt.args as { from?: unknown; to?: unknown; ids?: unknown };
    if (typeof args.from !== "string" || typeof args.to !== "string" || args.from === args.to || !Array.isArray(args.ids)) continue;
    const [destination, source] = await Promise.all([getInstance(orgId, args.from), getInstance(orgId, args.to)]);
    if (!source || !destination || source.module_name !== destination.module_name) continue;
    for (const id of args.ids) {
      if (typeof id !== "string") continue;
      const key = JSON.stringify([source.module_name, id]);
      const record: { module: string; id: string; edges: Array<[string, string]> } = records.get(key) ?? { module: source.module_name, id, edges: [] };
      record.edges.push([args.to, args.from]);
      records.set(key, record);
    }
  }
  let changed = 0;
  for (const record of records.values()) {
    const mover = getMover(record.module);
    if (!mover?.instancesOf) continue;
    const at = await mover.instancesOf(orgId, [record.id]);
    if (at.length !== 1) continue;
    const connected = recordedPlaces(record.edges, at[0]!);
    for (const old of connected) {
      changed += await healMovedRecordReferences(orgId, mover.kindFor(old), mover.kindFor(at[0]!), record.id);
    }
  }
  return changed;
}

/** Only places joined to the present list by actual move receipts are known. */
export function recordedPlaces(edges: Array<[string, string]>, current: string): string[] {
  const connected = new Set([current]);
  let previous = 0;
  while (connected.size !== previous) {
    previous = connected.size;
    for (const [a, b] of edges) {
      if (connected.has(a)) connected.add(b);
      if (connected.has(b)) connected.add(a);
    }
  }
  connected.delete(current);
  return [...connected];
}

export function registerMovedRecordReferencesHeal(): void {
  // SAYS-WHY: each move is kept as an undo receipt (issued_undos), which healRecordedMoves reads. This only points old links at the record's new address; no value changes.
  registerHealPass({
    name: "records.moved-references",
    since: "2026-12-27T00:00:00Z",
    shim: "api/src/platform/heal-moved-record-references.ts",
    visit: ({ orgId, since }) => healRecordedMoves(orgId, since),
  });
}
