// Who may take what with a record it deletes (#4115). A sync connection or a
// share link deleting a parent it made (a synced Loft) may take what it made
// inside (the synced corner), never what a person put there. The writer asks
// the origin itself, under its own lock, which of what is inside it made: an
// origin answers from its own records (the sync's mirror map, a share copy's
// origin reference), so a caller cannot hand in a person's shelf as its own.
import type { HeldThing } from "@cobblr/platform-contract/held-inside";

export interface DeleteOrigin {
  /** "sync" or "share": who answers. */
  kind: string;
  /** The sync connection or share link. */
  id: string;
}

type Owns = (orgId: string, originId: string, things: readonly HeldThing[]) => Promise<Iterable<string>>;
const owners = new Map<string, Owns>();

/** An origin says how to tell what it made. Registered where it deletes. */
export function registerDeleteOrigin(kind: string, owns: Owns): void {
  owners.set(kind, owns);
}

/** The ids among `things` this origin made; none for no origin or one nobody
 *  registered. */
export async function ownedByOrigin(orgId: string, origin: DeleteOrigin | undefined, things: readonly HeldThing[]): Promise<Set<string>> {
  if (!origin || !things.length) return new Set();
  const owns = owners.get(origin.kind);
  return owns ? new Set(await owns(orgId, origin.id, things)) : new Set();
}
