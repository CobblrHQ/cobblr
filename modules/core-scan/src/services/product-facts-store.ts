// What this instance has already found out about a product, so it is asked once.
//
// Research (product-research.ts) answers a product's empty fields from the
// public web. Its answers are kept here for every workspace on the instance,
// keyed by the product code: a barcode is the one proof that two workspaces
// mean the same thing. A name is not, so an item with no code keeps what was
// found in its own workspace (model-facts.ts).
//
// Only product facts a workspace may share are kept (shareableProductFields),
// and never a person's value: the callers write what a page or a listing said.
// A field nobody could answer is kept too, for less long, so it is not asked
// again on every scan.

import { platform } from "@cobblr/platform-contract";
import type { ScopedFieldDef } from "@cobblr/platform-contract/fact-scope";
import { gtinChecksumOk } from "@cobblr/platform-contract/identifier-check";
import { learnedFieldKey, shareableProductFields } from "@cobblr/platform-contract/learned-route";
import { isStoreCode } from "@cobblr/platform-contract/store-codes";

const NAMESPACE = "product-facts";
const DAY_MS = 86_400_000;
export const FACT_LIFETIME_MS = 180 * DAY_MS;
export const MISS_LIFETIME_MS = 30 * DAY_MS;

export type ProductFactValue = string | number;

export interface ProductFactSite {
  host: string;
  url: string;
  words: string;
}

export interface ProductFact {
  value: ProductFactValue;
  sites: ProductFactSite[];
  /** What other sites said instead. */
  others: Array<{ value: ProductFactValue; host: string }>;
  asked_at: string;
}

/** Asked, and nobody said. `read_by` is who read the results: a miss read by
 *  code alone is asked again by a workspace that has an AI to read them. */
export interface ProductFactMiss {
  missed: true;
  asked_at: string;
  read_by: "code" | "ai";
}

export type ProductFactEntry = ProductFact | ProductFactMiss;
type StoredFacts = Record<string, Record<string, ProductFactEntry>>;

export const isMiss = (e: ProductFactEntry): e is ProductFactMiss => "missed" in e;

/** The product a code names, as a GTIN-14, or null when it names none: a
 *  shop's own label and a code that fails its check digit are nobody's
 *  product. Pure. */
export function productFactKey(code: string | null | undefined): string | null {
  const c = (code ?? "").replace(/[\s-]/g, "");
  if (!/^\d{12,14}$/.test(c) || isStoreCode(c) || !gtinChecksumOk(c)) return null;
  return c.padStart(14, "0");
}

function alive(e: ProductFactEntry | undefined, now: number): boolean {
  const asked = Date.parse(e?.asked_at ?? "");
  if (!e || !Number.isFinite(asked)) return false;
  return now - asked < (isMiss(e) ? MISS_LIFETIME_MS : FACT_LIFETIME_MS);
}

// Two scans of one product finish together and each adds its fields: the
// second write would drop the first's. One change to a key at a time.
const changing = new Map<string, Promise<void>>();

async function change(key: string, edit: (stored: StoredFacts) => void): Promise<void> {
  const before = changing.get(key) ?? Promise.resolve();
  const mine = before
    .catch(() => {})
    .then(async () => {
      const cache = platform().sharedCache;
      const stored = (await cache.get<StoredFacts>(NAMESPACE, key)) ?? {};
      edit(stored);
      for (const [bundle, fields] of Object.entries(stored)) if (!Object.keys(fields).length) delete stored[bundle];
      if (Object.keys(stored).length) await cache.put(NAMESPACE, key, stored, FACT_LIFETIME_MS / 1000);
      else await cache.del(NAMESPACE, key);
    });
  changing.set(key, mine);
  try {
    await mine;
  } finally {
    if (changing.get(key) === mine) changing.delete(key);
  }
}

/** What is known of a product's fields in a bundle's table: facts and misses
 *  still inside their lifetime. */
export async function readProductFacts(key: string, bundle: string, now = Date.now()): Promise<Record<string, ProductFactEntry>> {
  const stored = await platform().sharedCache.get<StoredFacts>(NAMESPACE, key);
  return Object.fromEntries(Object.entries(stored?.[bundle] ?? {}).filter(([, e]) => alive(e, now)));
}

/** The same for many products at once, by key: one question for a whole list. */
export async function readManyProductFacts(keys: readonly string[], bundle: string, now = Date.now()): Promise<Map<string, Record<string, ProductFactEntry>>> {
  const out = new Map<string, Record<string, ProductFactEntry>>();
  if (!keys.length) return out;
  for (const [key, stored] of await platform().sharedCache.getMany<StoredFacts>(NAMESPACE, keys)) {
    out.set(key, Object.fromEntries(Object.entries(stored[bundle] ?? {}).filter(([, e]) => alive(e, now))));
  }
  return out;
}

/** The ways one product's code is written on a label: the GTIN-14 and the
 *  shorter codes it is padded from. Pure. */
export function writtenCodes(key: string): string[] {
  return [key, ...(key.startsWith("0") ? [key.slice(1)] : []), ...(key.startsWith("00") ? [key.slice(2)] : [])];
}

/** Keep what was found. Returns the fields kept: one whose definition or value
 *  may not leave a workspace is left out. */
export async function writeProductFacts(
  key: string,
  bundle: string,
  defs: readonly ScopedFieldDef[],
  facts: Readonly<Record<string, Omit<ProductFact, "asked_at">>>,
  now = Date.now(),
): Promise<string[]> {
  const shareable = shareableProductFields(defs, Object.fromEntries(Object.entries(facts).map(([f, x]) => [f, x.value])));
  const kept = Object.keys(facts).filter((f) => {
    const k = learnedFieldKey(f);
    return !!k && k in shareable;
  });
  if (!kept.length) return [];
  const asked_at = new Date(now).toISOString();
  await change(key, (stored) => {
    const table = (stored[bundle] ??= {});
    for (const f of kept) table[f] = { ...facts[f]!, asked_at };
  });
  return kept;
}

/** Keep that nobody answered these fields. A fact already held stays. */
export async function writeProductMisses(key: string, bundle: string, fields: readonly string[], readBy: "code" | "ai", now = Date.now()): Promise<void> {
  if (!fields.length) return;
  const asked_at = new Date(now).toISOString();
  await change(key, (stored) => {
    const table = (stored[bundle] ??= {});
    for (const f of fields) {
      const held = table[f];
      if (held && !isMiss(held) && alive(held, now)) continue;
      table[f] = { missed: true, asked_at, read_by: readBy };
    }
  });
}

/** Stop believing these fields: the next scan of the product asks again. */
export async function forgetProductFacts(key: string, bundle: string, fields: readonly string[]): Promise<void> {
  if (!fields.length) return;
  await change(key, (stored) => {
    for (const f of fields) delete stored[bundle]?.[f];
  });
}
