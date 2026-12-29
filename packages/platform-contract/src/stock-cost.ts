// What one unit of a tracked part cost, in the workspace's currency, asked at
// the moment the unit leaves the shelf so a later price change never restates
// what was already sold or built.

import { fieldCurrency } from "@cobblr/platform-contract/money";
import { SYSTEM_VIEWER } from "@cobblr/platform-contract/entity-resolvers";
import type { Platform } from "./index.js";

/** Null when the part has no cost, or is not there. Read as the system: a cost
 *  is hidden from a read that names no reader, and the books need it whoever
 *  pressed the button. Never show the answer to that person. */
export async function unitCostNow(platform: Platform, orgId: string, partId: string, userId: string | null): Promise<number | null> {
  // SYSTEM-READ: the books post what left the shelf at its cost, whoever pressed; the figure goes to the ledger, never to that person
  const fields = (await platform.entities.lookup(orgId, "inventory:part", partId, SYSTEM_VIEWER))?.fields;
  const cost = fields?.cost == null ? NaN : Number(fields.cost);
  if (!Number.isFinite(cost) || cost < 0) return null;
  const home = await platform.money.currency(orgId);
  const currency = fieldCurrency(fields!.metadata, "cost", home);
  if (currency === home) return cost;
  const day = await platform.accounts.dayFor(userId);
  const turned = await platform.money.total(orgId, [{ value: { amount: cost * 1_000_000, currency }, day }], home);
  return Object.keys(turned.excluded).length ? null : turned.amount / 1_000_000;
}
