// Purge only when the filament changes. A print in the filament the printer
// already holds needs no purge; the same type going to a darker colour needs a
// short one; anything else gets Bambu's default. When the last filament cannot
// be worked out, the full purge is used and the decision says so.

export interface Filament { type?: string | null; color?: string | null }
export type PurgeSource = "loaded-spool" | "last-job" | "card-last-print" | "printer-setting";
/** Where Cobblr looks for what was last on the printer, in this order. */
export const PURGE_SOURCE_ORDER: readonly PurgeSource[] = ["loaded-spool", "last-job", "card-last-print", "printer-setting"];
export const FULL_PURGE_MM = 105;
export const SHORT_PURGE_MM = 50;

export interface PurgeDecision {
  mm: 0 | 50 | 105;
  /** Plain words, for the job record. */
  reason: string;
  /** Which source the previous filament came from, null when none gave one. */
  basis: PurgeSource | null;
}

const typeOf = (f: Filament | null | undefined) => String(f?.type ?? "").trim().toUpperCase();
function rgb(c: unknown): [number, number, number] | null {
  const m = /^#?([0-9a-f]{6})([0-9a-f]{2})?$/i.exec(String(c ?? "").trim());
  if (!m) return null;
  const n = parseInt(m[1]!, 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}
function luminance([r, g, b]: [number, number, number]): number {
  const lin = (v: number) => { const s = v / 255; return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; };
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}
const known = (f: Filament | null | undefined): f is Filament => !!f && typeOf(f) !== "" && rgb(f.color) !== null;

/** The previous filament: the first source, in order, that names both a type and a colour. */
export function previousFilament(sources: Partial<Record<PurgeSource, Filament | null>>): { filament: Filament; basis: PurgeSource } | null {
  for (const basis of PURGE_SOURCE_ORDER) {
    const f = sources[basis];
    if (known(f)) return { filament: f, basis };
  }
  return null;
}

/** How much to purge before this print. Pure. */
export function pickPurge(sources: Partial<Record<PurgeSource, Filament | null>>, next: Filament | null | undefined): PurgeDecision {
  if (!known(next)) return { mm: FULL_PURGE_MM, basis: null, reason: "full purge: the new file's filament (type and colour) could not be worked out" };
  const prev = previousFilament(sources);
  if (!prev) return { mm: FULL_PURGE_MM, basis: null, reason: "full purge: what was last on the printer is not known" };
  const { filament, basis } = prev;
  if (typeOf(filament) !== typeOf(next)) return { mm: FULL_PURGE_MM, basis, reason: `full purge: the type changes (${typeOf(filament)} to ${typeOf(next)})` };
  const a = rgb(filament.color)!;
  const b = rgb(next.color)!;
  if (a.join() === b.join()) return { mm: 0, basis, reason: "no purge: same filament type and colour as the last print" };
  if (luminance(b) < luminance(a)) return { mm: SHORT_PURGE_MM, basis, reason: "short purge: same type, going to a darker colour" };
  return { mm: FULL_PURGE_MM, basis, reason: "full purge: same type, going to a lighter colour" };
}
