import { ActionRefusal, platform, type BlockRef } from "@cobblr/platform-contract";
import type { Db } from "./revisions.js";

/** Ask before opening a production transaction: a source may release due documents. */
export async function refuseProductionStop(orgId: string, refs: readonly BlockRef[]): Promise<void> {
  const stops = await platform().blocks.on(orgId, { act: "start", refs });
  if (stops.length) throw new ActionRefusal(stops.map((s) => s.sentence).join(" "));
}

export async function refuseOrderStop(db: Db, orgId: string, id: string): Promise<void> {
  const order = await db.selectFrom("builds_planned").select("build_id").where("id", "=", id).executeTakeFirst();
  await refuseProductionStop(orgId, [{ kind: "builds:work-order", id }, ...(order ? [{ kind: "builds:build", id: order.build_id }] : [])]);
}
