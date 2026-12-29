import type { Kysely } from "kysely";
import { platform } from "@cobblr/platform-contract";
import type { SalesDB } from "./db.js";
import { recoverStockDraws } from "./stock-draw.js";
import { tellOrderMoney } from "./order-money.js";

export async function withOrderLock<T>(db: Kysely<SalesDB>, orgId: string, userId: string | null, orderId: string, work: () => Promise<T>): Promise<T> {
  const done = await platform().exclusive.serial(`sales:order:${orgId}:${orderId}`, async () => {
    await recoverStockDraws(db, orgId, userId, orderId);
    return work();
  });
  // Every change to an order's money goes through here; what was not marked costs one read.
  await tellOrderMoney(db, orgId, orderId);
  return done;
}
