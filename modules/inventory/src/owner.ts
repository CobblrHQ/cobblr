// Whose stock it is. Most of what a workspace counts is its own; a job shop
// also holds its customers' parts while it works on them. Those are counted,
// placed and labelled like any stock, but they are never ours: no cost, nothing
// added to what the stock is worth, never sold, and never counted together
// with ours (migration 0035).

import type { Kysely } from "kysely";
import type { InventoryDB } from "./db.js";

export interface OwnerColumns {
  owner_kind: string | null;
  owner_id: string | null;
  owner_name: string | null;
}

const text = (v: unknown, max: number): string | null => (typeof v === "string" && v.trim() ? v.trim().slice(0, max) : null);

/** The owner a caller names, or null when it is ours. A name is what makes it
 *  somebody's: an owner without one could not be told to a person. */
export function readOwner(raw: unknown): (OwnerColumns & { owner_ref: string | null }) | { error: string } | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "object" || Array.isArray(raw)) return { error: "Say whose it is as { name, kind?, id?, ref? }." };
  const o = raw as Record<string, unknown>;
  const name = text(o.name, 200);
  if (!name) return { error: "Say whose it is: the owner needs a name." };
  return { owner_name: name, owner_kind: text(o.kind, 100), owner_id: text(o.id, 100), owner_ref: text(o.ref, 200) };
}

/** The owner a record made from this one keeps: split stock stays theirs. The
 *  ref stays behind, since it names the one record a receipt made. */
export function ownerColumns(row: OwnerColumns): OwnerColumns {
  return { owner_kind: row.owner_kind, owner_id: row.owner_id, owner_name: row.owner_name };
}

export async function ownerOf(db: Kysely<InventoryDB>, partId: string): Promise<OwnerColumns> {
  const row = await db.selectFrom("inventory_parts").select(["owner_kind", "owner_id", "owner_name"]).where("id", "=", partId).executeTakeFirst();
  return row ? ownerColumns(row) : { owner_kind: null, owner_id: null, owner_name: null };
}

/** One owner: the same record where both name one, else the same name. */
export function sameOwner(a: OwnerColumns, b: OwnerColumns): boolean {
  if (!a.owner_name || !b.owner_name) return !a.owner_name && !b.owner_name;
  if (a.owner_id && b.owner_id) return a.owner_id === b.owner_id && a.owner_kind === b.owner_kind;
  return a.owner_name.toLowerCase() === b.owner_name.toLowerCase();
}

export const ownedBy = (o: OwnerColumns): string => (o.owner_name ? `belongs to ${o.owner_name}` : "is yours");

export const costOnOwned = (owner: string): string =>
  `This belongs to ${owner}, so it has no cost here and is left out of what your stock is worth.`;
