// One place cannot hold two things with the same name.
//
// "Each rack in Den should have Shelf 1..5" was asked of an assistant against a
// Den where Rack 1 already had a Shelf 1 and a Shelf 2. Sixty creates went
// through unchecked, so Rack 1 ended up with two Shelf 1s and two Shelf 2s and
// the user was told "all done". Nothing in the write path had an opinion about
// it: the assistant was expected to look first, and an assistant that forgets
// leaves the damage behind.
//
// So the rule lives here, under every writer, rather than in a prompt. A second
// "Shelf 1" under the same rack is refused and the caller is told which one is
// already there — including an assistant, which can then say so instead of
// inventing a duplicate. Two bins genuinely both called "Bin" is a real thing
// people have, so `allow_duplicate` gets you through deliberately.
//
// Scoped to SIBLINGS, not the workspace: Rack 1/Shelf 1 and Rack 2/Shelf 1 are
// different shelves and both are correct.

import type { Kysely } from "kysely";
import { sql } from "kysely";
import type { PlaceTx } from "@cobblr/platform-contract/place-lock";
import type { CoreLocationsDB } from "../db.js";

export interface SiblingRow {
  id: string;
  name: string;
}

/** The existing child of `parentId` that already carries this name, if any.
 *  Case- and whitespace-insensitive: "shelf 1" and "Shelf 1 " are the same
 *  shelf to a person, and a rule people cannot predict is worse than none.
 *
 *  ONLY UNDER THE TREE LOCK (#7921): a check another door can beat before the
 *  write is no check, so this takes the PlaceTx only withPlaceLock hands out
 *  (place-lock.ts), and the write it decides goes in the same transaction. A
 *  door that wants to refuse early, before it locks, asks siblingNamedEarly
 *  and checks again here. */
export async function siblingNamed(
  tx: PlaceTx<CoreLocationsDB>,
  parentId: string | null,
  name: string,
  except?: string | string[],
): Promise<SiblingRow | null> {
  return namesake(tx, parentId, name, except);
}

/** The same question asked outside the lock: an early refusal, so a plain
 *  clash answers before anything is locked. Its "none" decides nothing; the
 *  write asks siblingNamed again under the lock. */
export async function siblingNamedEarly(
  db: Kysely<CoreLocationsDB>,
  parentId: string | null,
  name: string,
  except?: string | string[],
): Promise<SiblingRow | null> {
  return namesake(db, parentId, name, except);
}

async function namesake(
  db: Kysely<CoreLocationsDB>,
  parentId: string | null,
  name: string,
  except?: string | string[],
): Promise<SiblingRow | null> {
  let q = db
    .selectFrom("core_locations_locations")
    .select(["id", "name"])
    .where(sql<boolean>`lower(btrim(name)) = lower(btrim(${name}))`);
  q = parentId === null ? q.where("parent_id", "is", null) : q.where("parent_id", "=", parentId);
  const skip = (Array.isArray(except) ? except : except ? [except] : []).filter(Boolean);
  if (skip.length) q = q.where("id", "not in", skip);
  const row = await q.executeTakeFirst();
  return row ?? null;
}

/** The name a place an Undo puts back under `parentId` comes back with: its
 *  own, unless a place made or moved there since carries it, and then
 *  "Shelf 1 (restored)", then "(restored 2)". `beside` are places that stood
 *  there with it under one name before (a pair kept on purpose, going back
 *  together), which it may sit beside again. Undo always brings the place
 *  back, with its id, so its label still finds it; it never makes two of one
 *  name to do it (#4115). */
export async function restoredName(tx: PlaceTx<CoreLocationsDB>, parentId: string | null, was: string, selfId: string, beside: string[] = []): Promise<string> {
  let name = was;
  for (let n = 1; await siblingNamed(tx, parentId, name, [selfId, ...beside]); n++) name = n === 1 ? `${was} (restored)` : `${was} (restored ${n})`;
  return name;
}

/** A place an Undo put back under a new name, said the way the page's
 *  delete Undo says it. */
export interface RenamedBack {
  from: string;
  to: string;
}

export function renamedBackSentence(renamed: RenamedBack[]): string {
  return renamed.map((r) => ` ${r.from} came back as ${r.to}, since another ${r.from} is there now.`).join("");
}

export const DUPLICATE_SIBLING = "duplicate_sibling";

/** Store on the row whether its name, where it now is, is one the person kept
 *  beside another on purpose (migrations/0008). Called after every write that
 *  passed the name rule: `kept` is that write's allow_duplicate (or an Undo's),
 *  and then the row is marked only if it really has a namesake. A write
 *  without it passed the check, so the row is the only one of its name and
 *  the mark comes off. Nothing else sets it, so a unique index over the rows
 *  without it holds every duplicate nobody chose. */
export async function rememberDuplicateChoice(db: Kysely<CoreLocationsDB>, id: string, kept: boolean): Promise<void> {
  if (!kept) {
    await db.updateTable("core_locations_locations").set({ duplicate_ok: false }).where("id", "=", id).where("duplicate_ok", "=", true).execute();
    return;
  }
  await sql`
    update core_locations_locations l set duplicate_ok = exists (
      select 1 from core_locations_locations s
      where s.id <> l.id and s.parent_id is not distinct from l.parent_id and lower(btrim(s.name)) = lower(btrim(l.name))
    )
    where l.id = ${id}
  `.execute(db);
}

/** Said the same way wherever it is refused, because an assistant reads this
 *  string and repeats it to the person who asked. */
/** A move refused for the name, in words a person reads on a toast too (the
 *  floor plan's drag shows it as it is): it was not moved, never "created". */
export function duplicateSiblingMoveMessage(name: string, placeName: string | null): string {
  const where = placeName ? `"${placeName}"` : "The top level";
  return `${where} already has something called "${name.trim()}", so it was not moved there. Rename one of them first.`;
}

export function duplicateSiblingMessage(name: string, placeName: string | null): string {
  const where = placeName ? `"${placeName}"` : "the top level";
  return `${where} already has something called "${name.trim()}", so nothing was created. If you really want a second one, ask again with allow_duplicate.`;
}
