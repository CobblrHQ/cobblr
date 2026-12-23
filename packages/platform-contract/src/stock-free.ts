// How many of a stocked thing are free for a purpose: the one answer.
//
// A shop must not promise the same part twice. Stock is held in several
// places (a card kept at a closet and on two ambulances) and set aside for
// several purposes (a draft order, a project, a build), and every module that
// asks "how many can I use?" used to read the record's own count and subtract
// whatever list it kept itself. Inventory publishes the record's stock figures
// (`stock_total` across places, `holds` by what they are held for); this is the
// one rule that turns them into a number, read by Sales, Builds and Projects.
//
// The purpose is the asker's own target ("sales/order/<id>"): what is held for
// it is not held against it. Holds for anything else are not free.

/** One reservation on a record, for the thing it is held for. */
export interface StockHold {
  qty: number;
  /** "module/entity_type/entity_id" of what it is held for. */
  target: string;
}

/** The key a hold's target is written as. */
export function holdTarget(module: string, entityType: string, entityId: string): string {
  return `${module}/${entityType}/${entityId}`;
}

const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v)) ? Number(v) : null);

/** The holds a record carries, whatever shape they arrived in. */
export function holdsOf(fields: Record<string, unknown> | null | undefined): StockHold[] {
  const raw = fields?.holds;
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((h) => {
    const qty = num((h as StockHold | null)?.qty);
    const target = (h as StockHold | null)?.target;
    return qty !== null && qty > 0 && typeof target === "string" ? [{ qty, target }] : [];
  });
}

/** What is on the shelf across every place the thing is kept. */
export function stockTotalOf(fields: Record<string, unknown> | null | undefined): number {
  return Math.max(0, num(fields?.stock_total) ?? num(fields?.qty) ?? 0);
}

export interface FreeForOptions {
  /** What the asker wants it for: holds for this are not held against it. */
  purpose?: string;
  /** Modules whose holds the asker already counts itself (Sales keeps its own
   *  holds list and subtracts it), so they are not taken off twice. */
  ignoreModules?: readonly string[];
}

/** Free for this purpose: the total across places, less every hold that is not
 *  the asker's own. Never below zero. */
export function freeFor(fields: Record<string, unknown> | null | undefined, opts: FreeForOptions = {}): number {
  const held = holdsOf(fields)
    .filter((h) => h.target !== opts.purpose && !opts.ignoreModules?.includes(h.target.split("/")[0]!))
    .reduce((n, h) => n + h.qty, 0);
  return Math.max(0, Math.round((stockTotalOf(fields) - held) * 1e9) / 1e9);
}
