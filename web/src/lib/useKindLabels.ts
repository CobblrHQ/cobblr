// The words a surface uses for a kind: the collection's name and its item
// noun, from the workspace's own instances. One hook so a chip, a bin sheet
// and an activity row all say "Bookshelf" and "book" for `bookshelf:item`
// rather than each reaching for the id (the 2026-09-12 review saw
// `bookshelf:item`, INVENTORY:PART and "only part in this bin" on three
// surfaces for one book). Shares App's ["instances", slug] cache key, so it
// costs no extra fetch.
import { useQuery } from "@tanstack/react-query";
import { collectionLabelFor, fieldKindOf, itemNounForKind, itemNounPluralForKind, viewTypeLabel } from "@cobblr/platform-contract/kind-label";
import { pluralise } from "@cobblr/platform-contract/plural";
import { api } from "./api";
import { productWords } from "./product";

export function useKindLabels(slug: string | null | undefined) {
  const q = useQuery({
    queryKey: ["instances", slug],
    queryFn: () => api.listInstances(slug!),
    enabled: !!slug,
    staleTime: 30_000,
  });
  const instances = q.data?.items ?? [];
  // A module's own kind may have a word of this product's; a collection the
  // workspace made keeps the name its people gave it.
  const word = (kind: string | null | undefined) => (kind ? productWords.records[kind] : undefined);
  const collection = (kind: string | null | undefined) => {
    const one = word(kind)?.one;
    return one ? one.charAt(0).toUpperCase() + one.slice(1) : collectionLabelFor(kind, instances);
  };
  return {
    /** "Bookshelf" for bookshelf:item, "Part" for inventory:part. */
    collection,
    /** A resolved record's collection: "Grocery" for a part in the groceries
     *  instance, where `collection(kind)` would say "Part". */
    record: (record: { kind: string; instance?: string | null }) => collection(fieldKindOf(record)),
    /** "book" for bookshelf:item, "part" for inventory:part. */
    noun: (kind: string | null | undefined) => word(kind)?.one ?? itemNounForKind(kind, instances),
    /** "books"; "people" when the collection chose it in Presentation. */
    plural: (kind: string | null | undefined) => word(kind)?.many ?? itemNounPluralForKind(kind, instances, pluralise),
    /** "Gallery", "Cards", "Board". */
    viewType: viewTypeLabel,
    /** The instance for an instance kind, when a caller needs more than words. */
    instances,
  };
}
