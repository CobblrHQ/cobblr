// What a delete of a record would take with it, so a machine's delete never
// takes what a person put there (#9775).
//
// A delete is not local. A place's delete takes every place under it and
// empties everything kept there, and any kind can hold things (a shelf, a
// toolbox, a backpack). So an automated delete of a record a machine made (an
// import's undo, a scan sent back, a share's copy, a sync's mirror) first asks
// this, and keeps or refuses instead of deleting when anything is there that
// it did not make itself.
import { platform } from "@cobblr/platform-contract/platform-runtime";

export interface HeldThing {
  kind: string;
  id: string;
}

/** The records of the same kind under this one, by id at every level (the
 *  writer's dependentIds), and everything placed in it or in any of them,
 *  less `except` (what the caller made itself, by id). Empty when a delete
 *  would take nothing but the record. */
export async function heldInside(orgId: string, kind: string, id: string, opts: { except?: Iterable<string> } = {}): Promise<HeldThing[]> {
  const writer = await platform().entities.getWriter(orgId, kind);
  const under = writer?.dependentIds ? await writer.dependentIds(orgId, id) : [];
  const baseKind = await platform().entities.baseKindOf(orgId, kind);
  const found = new Map<string, HeldThing>();
  for (const u of under) found.set(u, { kind: baseKind, id: u });
  for (const container of [id, ...under]) {
    for (const c of await platform().placement.contents({ orgId, container: { kind: baseKind, id: container } })) found.set(c.id, { kind: c.kind, id: c.id });
  }
  for (const x of opts.except ?? []) found.delete(x);
  found.delete(id);
  return [...found.values()];
}

/** "Cordless drill", "Cordless drill and 2 more": what a note names when a
 *  record was kept because of what is in it. */
export async function heldWords(orgId: string, held: readonly HeldThing[]): Promise<string> {
  if (!held.length) return "";
  const first = held[0]!;
  const snap = await platform().entities.snapshot(orgId, first.kind, first.id).catch(() => null);
  const name = String(snap?.name ?? snap?.title ?? "something");
  return held.length === 1 ? name : `${name} and ${held.length - 1} more`;
}

/** What a machine's delete of a record answers when something is kept in it:
 *  it was not deleted (#4115). Callers that hold or report a refusal look for
 *  this rather than a message. */
export class HeldInsideError extends Error {
  readonly code = "held_inside";
  constructor(what: string) {
    super(`${what} has things kept in it, so it was not deleted`);
  }
}

export function isHeldInside(err: unknown): err is HeldInsideError {
  return (err as { code?: unknown } | null)?.code === "held_inside";
}
