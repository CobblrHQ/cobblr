// A line of product (a brand's PLA) is one type however many colours it comes in.
//
// A bundle's `parent.key_fields` names what makes two spools the same TYPE,
// colour among them, so a Kingroon PETG in white and one in red are two types
// and a recount can tell them apart. A spool filed with a colour and no type to
// match used to get a type of its own, named like the spool: eight colours of one
// brand's PLA became eight one-spool types. `line_key_fields` is the looser key
// (brand, material, diameter) a bundle declares for that case: with no type of
// the spool's exact colour, it goes under the line's own type, found or made, and
// keeps its colour on itself.

type Row = Record<string, unknown>;

/** A type that holds a whole line: every key beyond the line's own is blank. */
export function isLineType(fieldVal: (row: Row, f: string) => string, row: Row, keyFields: readonly string[], lineKeyFields: readonly string[]): boolean {
  return lineKeyFields.length > 0 && keyFields.filter((f) => !lineKeyFields.includes(f)).every((f) => fieldVal(row, f) === "");
}

/** What a line's type is called: the brand, the line if the spool names one, and
 *  the material ("Jessie PLA"), never the name of the spool that made it. */
export function lineTypeName(manufacturer: unknown, meta: Row): string | null {
  const parts = [manufacturer, meta.line, meta.material].map((x) => (x == null ? "" : String(x).trim())).filter(Boolean);
  const name = parts.join(" ").slice(0, 200);
  return name || null;
}
