// A filter that is given and then dropped answers a different question: the
// History of one record, asked by its id alone, came back as the whole
// workspace's (#10067). A list route reads its filters here; a new route
// refuses what it cannot use, and one with callers already decides what it may
// skip (activity-filters.ts).

const PATTERNS = {
  kind: /^(?:([a-z0-9][a-z0-9_-]*):)?([a-z0-9_-]+)$/,
  slug: /^[a-z0-9][a-z0-9_-]*$/,
};

export class UnusableFilter extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnusableFilter";
  }
}

/** The query's filters as strings, or a refusal: a name the route does not
 *  take, one given twice, or an empty value. */
export function readFilters<K extends string>(query: Record<string, unknown>, known: readonly K[]): Partial<Record<K, string>> {
  const out: Partial<Record<K, string>> = {};
  for (const [name, value] of Object.entries(query)) {
    if (!(known as readonly string[]).includes(name)) throw new UnusableFilter(`This list has no filter called "${name}". It takes: ${known.join(", ")}.`);
    if (typeof value !== "string" || !value.trim()) throw new UnusableFilter(`The filter "${name}" needs one value.`);
    out[name as K] = value.trim();
  }
  return out;
}

export function positiveInt(name: string, value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < 1) throw new UnusableFilter(`"${name}" is a whole number above zero.`);
  return n;
}

export function commaList<T extends string>(name: string, value: string | undefined, allowed?: readonly T[]): T[] | undefined {
  if (value === undefined) return undefined;
  const parts = value.split(",").map((s) => s.trim()).filter(Boolean) as T[];
  if (!parts.length || (allowed && parts.some((p) => !allowed.includes(p)))) throw new UnusableFilter(allowed ? `"${name}" is one or more of: ${allowed.join(", ")}.` : `"${name}" needs at least one value.`);
  return parts;
}

export function kindFilter(value: string | undefined): { module?: string; type: string } | undefined {
  if (value === undefined) return undefined;
  const m = PATTERNS.kind.exec(value);
  if (!m) throw new UnusableFilter(`"${value}" is not a record kind.`);
  return { ...(m[1] ? { module: m[1] } : {}), type: m[2]! };
}

export function slugFilter(name: string, value: string | undefined): string | undefined {
  if (value !== undefined && !PATTERNS.slug.test(value)) throw new UnusableFilter(`"${value}" is not a ${name}.`);
  return value;
}
