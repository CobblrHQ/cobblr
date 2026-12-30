// The links between records, read for a whole page at once.
//
// A page made of other reads (the dashboard) asks the same links again for
// each collection it draws: which of these rows is a place of a card, which
// units a model has. In a request that only reads, one question is asked of
// the database once (perReadRequest); a write to the links forgets the
// answers, so no request reads a link as it was before it changed it.

import type { PlatformPairings } from "@cobblr/platform-contract";
import { forgetPerRequest, perReadRequest } from "../lib/request-context.js";

const PREFIX = "pairings:";

/** Every write to entity_pairings calls this when it is done. */
export const pairingsChanged = (): void => forgetPerRequest((key) => key.startsWith(PREFIX));

/** Ask once per read-only request. The order of the ids is not part of the
 *  question, and each asker gets rows of its own, for it may change them. */
export async function sharedPairingRead<R extends object>(name: string, q: Readonly<Record<string, string | readonly string[] | undefined>>, load: () => Promise<R[]>): Promise<R[]> {
  const asked = Object.entries(q)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([k, v]) => [k, typeof v === "string" ? v : [...new Set(v)].sort()]);
  const rows = await perReadRequest(`${PREFIX}${name}:${JSON.stringify(asked)}`, load);
  return rows.map((r) => ({ ...r }));
}

type Reads = Pick<PlatformPairings, "findByTargets" | "findBySources" | "countByTargets">;
const db = async () => (await import("../db/meta.js")).meta;

export const pairingReads: Reads = {
  findByTargets: async (q) => {
    if (q.targetIds.length === 0) return [];
    return sharedPairingRead("by-targets", { ...q }, async () => {
      // Distinct: a link a module once wrote twice is one link (#8040).
      let find = (await db())
        .selectFrom("entity_pairings")
        .select(["source_id as sourceId", "source_kind as sourceKind", "target_id as targetId"])
        .distinct()
        .where("org_id", "=", q.orgId)
        .where("target_kind", "=", q.targetKind)
        .where("relationship_kind", "=", q.relationshipKind)
        .where("target_id", "in", q.targetIds);
      // No source kind: every kind matched to these targets (#5434).
      if (q.sourceKind !== undefined) find = find.where("source_kind", "=", q.sourceKind);
      return find.execute();
    });
  },
  findBySources: async (q) => {
    if (q.sourceIds.length === 0) return [];
    return sharedPairingRead("by-sources", { ...q }, async () =>
      (await db())
        .selectFrom("entity_pairings")
        .select(["source_id as sourceId", "target_id as targetId"])
        .distinct()
        .where("org_id", "=", q.orgId)
        .where("source_kind", "=", q.sourceKind)
        .where("target_kind", "=", q.targetKind)
        .where("relationship_kind", "=", q.relationshipKind)
        .where("source_id", "in", q.sourceIds)
        .execute());
  },
  // count(*) + max(created_at) grouped by target, in ONE query for the whole
  // page. Rides entity_pairings_target_idx (org_id, target_kind, target_id).
  // NOT filtered by source_kind on purpose: "how many units does this model
  // have" counts every unit paired to it, whatever kind the unit row is: the
  // relationship is what makes it a unit, not the kind.
  countByTargets: async (q) => {
    if (q.targetIds.length === 0) return [];
    return sharedPairingRead("count-by-targets", { ...q }, async () => {
      const rows = await (await db())
        .selectFrom("entity_pairings")
        .select(({ fn }) => ["target_id as targetId", fn.count<number>("source_id").distinct().as("count"), fn.max("created_at").as("latestCreatedAt")])
        .where("org_id", "=", q.orgId)
        .where("target_kind", "=", q.targetKind)
        .where("relationship_kind", "=", q.relationshipKind)
        .where("target_id", "in", q.targetIds)
        .groupBy("target_id")
        .execute();
      return rows.map((r) => ({
        targetId: r.targetId,
        // pg returns count as a string over the wire; the contract says number.
        count: Number(r.count),
        latestCreatedAt: new Date(r.latestCreatedAt as unknown as string).toISOString(),
      }));
    });
  },
};
