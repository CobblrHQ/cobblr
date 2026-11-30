// A field hidden from its writer is never changed blind (#7921 class 1, the
// write side).
//
// A field scoped to a capability is left out of everything its reader is
// sent (field-scope-projection.ts), so a person without it never sees what it
// holds. A write that names it still landed: a member allowed to edit parts,
// not to see costs, sent { description: "overwritten blind" } and the owner
// read that back. The page never offers the field, but REST, MCP and Cobb on
// the person's own token could.
//
// A form or an import that sends the whole record carries the hidden field
// back unchanged, and that is no write: only a value that would change is
// refused. "Unchanged" is the stale-edit check's own idea of it (sameStored),
// so the two never disagree about whether a save touches a field.
import { sameStored } from "@cobblr/platform-contract/edited-from";

const bag = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});

/** The hidden fields `body` would change on a record that holds `current`
 *  ({} for a new record), by name: a top-level field, or a custom field under
 *  `metadata` (named `metadata.<key>`, as the stale-edit check names it). */
export function blindWrites(current: Record<string, unknown>, body: Record<string, unknown>, hidden: ReadonlySet<string>): string[] {
  if (hidden.size === 0) return [];
  const out: string[] = [];
  for (const [field, value] of Object.entries(body)) {
    if (field === "metadata") {
      const now = bag(current.metadata);
      for (const [key, sent] of Object.entries(bag(value))) {
        if (hidden.has(key) && !sameStored(now[key], sent)) out.push(`metadata.${key}`);
      }
      continue;
    }
    if (hidden.has(field) && !sameStored(current[field], value)) out.push(field);
  }
  return out;
}

/** What a refused write says: never the field's name or its value, which are
 *  the person's to learn only from someone who may read them. */
export const BLIND_WRITE_REFUSAL = "This changes a field you can't see, so nothing was saved. Ask someone who can see it to make that change.";
