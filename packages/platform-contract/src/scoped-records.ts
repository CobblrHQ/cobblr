// Records read by where each one is.
//
// A kind says in its manifest which field means "the same place" for it
// (`duplicateScope`: a shelf's parent, a part's location). Two questions are
// asked of that from different sides: a link that points at nothing (a broken
// link, core-ai's) and a place nothing points at (an empty one,
// core-locations'). One reading, so the two can't come to disagree.

import type { CommandReader } from "@cobblr/platform-contract/module-commands";

export interface ScopedRow {
  id: string;
  title: string;
  /** The value of whatever field this kind says means "the same place". */
  scope: string;
}

export interface ScopedKind {
  id: string;
  noun: string;
  scopeField: string;
  rows: ScopedRow[];
}

/** A listed record is `{id, title, fields:{…}}`: the columns live a level
 *  down, and the reading of a duplicate depends on getting the SCOPE right:
 *  read it wrong and every "Shelf 1" in the workspace looks like a duplicate
 *  of every other one. */
export function scopedRow(rec: unknown, scopeField: string): ScopedRow | null {
  const r = rec as { id?: unknown; title?: unknown; fields?: Record<string, unknown> } | null;
  const id = typeof r?.id === "string" ? r.id : null;
  const f = r?.fields ?? {};
  const title =
    typeof r?.title === "string" && r.title
      ? r.title
      : typeof f.name === "string"
        ? f.name
        : typeof f.title === "string"
          ? f.title
          : null;
  if (!id || !title) return null;
  const raw = scopeField === "workspace" ? "" : f[scopeField];
  // A record whose scope field is empty is "loose": every loose one shares a
  // scope, which is right: two "Shelf 1"s filed nowhere are still two of them.
  return { id, title, scope: typeof raw === "string" ? raw : raw == null ? "" : String(raw) };
}

/** What a kind is called in a sentence. */
export function kindNoun(k: { id: string; display_name?: string | null }): string {
  return (k.display_name ?? k.id.split(":").pop() ?? "record").toLowerCase();
}

/** One pass over everything a kind has said can be read as "inside something".
 *
 *  `whole` matters more than it looks: a capped list makes every record beyond
 *  it invisible, and an invisible record is indistinguishable from one that
 *  does not exist. Both readings would then be WRONG in the dangerous
 *  direction (clearing a good link, deleting a full shelf), so a caller with
 *  part of the records offers nothing rather than guessing. */
export async function readScoped(read: CommandReader): Promise<{ kinds: ScopedKind[]; ids: Set<string>; whole: boolean } | null> {
  const kindRecs = (await read.kinds().catch(() => [])).filter((k) => k.duplicate_scope && k.duplicate_scope !== "workspace");
  if (!kindRecs.length) return null;
  const kinds: ScopedKind[] = [];
  const ids = new Set<string>();
  let whole = true;
  for (const k of kindRecs) {
    const listed = await read.list(k.id);
    if (!listed) return null;
    if (!listed.whole) whole = false;
    const scopeField = String(k.duplicate_scope);
    const rows = listed.items.map((rec) => scopedRow(rec, scopeField)).filter((x): x is ScopedRow => !!x);
    for (const row of rows) ids.add(row.id);
    kinds.push({ id: k.id, noun: kindNoun(k), scopeField, rows });
  }
  return { kinds, ids, whole };
}
