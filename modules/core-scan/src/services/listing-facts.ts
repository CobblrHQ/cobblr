// What the listing we already hold says about a product's fields.
//
// A barcode lookup brings back a name, a description and the titles shops sell
// it under. With an AI connected the router reads them; with none, "This Napa
// Valley Cabernet Sauvignon" sat on the row beside an empty Region. Code reads
// them here: the one choice a field's list names, and a number written with
// the field's unit beside its name. Two different answers are none. Pure.

import { factScopeOf } from "@cobblr/platform-contract/fact-scope";
import { emptyFields, valuesSaid, type FactField } from "./fact-text.js";

export interface ListingRow {
  suggested_name: string | null;
  suggested_metadata: unknown;
}

const str = (v: unknown): string[] => (typeof v === "string" && v.trim() ? [v.trim()] : []);

function offerTitles(raw: unknown): string[] {
  const offers = (raw as { offers?: unknown } | null)?.offers;
  return Array.isArray(offers) ? offers.slice(0, 20).flatMap((o) => str((o as { title?: unknown } | null)?.title)) : [];
}

/** The listing's own words on a row: its name, its description and the titles
 *  of the offers it came with. */
export function listingTexts(row: ListingRow): string[] {
  const meta = (row.suggested_metadata ?? {}) as { description?: unknown; raw?: unknown };
  const raw = (meta.raw ?? null) as { description?: unknown; title?: unknown; upcitemdb?: unknown } | null;
  return [...new Set([...str(row.suggested_name), ...str(meta.description), ...str(raw?.title), ...str(raw?.description), ...offerTitles(raw), ...offerTitles(raw?.upcitemdb)])];
}

/** The values the listing gives for the empty product fields. */
export function listingFacts(
  texts: readonly string[],
  fields: ReadonlyArray<FactField & { field_role?: string | null; fact_scope?: string | null }>,
  values: Readonly<Record<string, unknown>>,
): Record<string, string | number> {
  const out: Record<string, string | number> = {};
  for (const f of emptyFields(fields, values)) {
    if (factScopeOf(f) !== "model" || f.field_role) continue;
    const said = new Set(texts.flatMap((t) => valuesSaid(t, f)));
    if (said.size === 1) out[f.name] = [...said][0]!;
  }
  return out;
}
