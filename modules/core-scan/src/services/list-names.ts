// The names a list goes by on a page, beyond its label: an assistant says
// "Spools" because that is what the Spools page calls the list, while the scan
// menu calls it Filament (#9875). One place reads a list's names, so the add
// door and the filing door answer to the same ones.
import { platform } from "@cobblr/platform-contract";

export interface ListEntryRef {
  module: string;
  instance?: string | null;
  kind: string;
  label: string;
  noun: string;
}

interface KindNames {
  id: string;
  instance_name?: string | null;
  display_name?: string | null;
  display_name_plural?: string | null;
}

export const menuKey = (e: Pick<ListEntryRef, "module" | "instance" | "kind">) => `${e.module}:${e.instance ?? ""}:${e.kind}`;

/** Every name a person may call this list by, lowercased: what the menu says
 *  and what its kind goes by (singular and plural). Pure. */
export function namesSeenFor(entry: ListEntryRef, kinds: readonly KindNames[]): string[] {
  const row = kinds.find((k) => k.id === entry.kind);
  return [...new Set([entry.label, entry.noun, row?.display_name, row?.display_name_plural].map((n) => (n ?? "").trim().toLowerCase()).filter(Boolean))];
}

export async function listNamesSeen(orgId: string, menu: readonly ListEntryRef[]): Promise<Map<string, string[]>> {
  const kinds = (await platform().entities.listKindsForOrg(orgId).catch(() => [])) as KindNames[];
  return new Map(menu.map((e) => [menuKey(e), namesSeenFor(e, kinds)]));
}
