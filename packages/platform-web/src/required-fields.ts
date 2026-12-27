import { isMaskedSecret, isStoredSecret } from "@cobblr/platform-contract/secret-field";
// Which required fields a record, or a form about to make one, has no value in.
//
// A create may leave a required field empty (capture comes before structure:
// a scan or "add a part called X" is never refused for it), so a person's New
// form asks for them before saving and offers to save anyway, and a list says
// how many of its records still need one. One reading of "empty" for both.

export interface RequiredLike {
  name: string;
  display_label: string;
  required?: boolean | null;
  type?: string;
}

const empty = (v: unknown) => ((isMaskedSecret(v) || isStoredSecret(v)) && v.has_value === false) || v === null || v === undefined || (typeof v === "string" && v.trim() === "") || (Array.isArray(v) && v.length === 0);

/** The required fields with nothing in them. `values` is the record's
 *  metadata (or a form's draft), with top-level values read as a fallback. */
export function missingRequired<T extends RequiredLike>(defs: readonly T[], values: Record<string, unknown> | null | undefined, topLevel?: Record<string, unknown> | null): T[] {
  return defs.filter((d) => d.required && d.type !== "computed" && empty(values?.[d.name]) && empty(topLevel?.[d.name]));
}

/** What a new record's fields start with: the defaults this person's role was
 *  given, as the type each field stores. A value that does not fit its field is
 *  left out rather than written wrong. */
export function fieldDefaults(defs: ReadonlyArray<{ name: string; type?: string; default_value?: string; choices?: readonly string[] | null }>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const d of defs) {
    const said = d.default_value?.trim();
    if (!said || d.type === "computed" || d.type === "secret" || d.type === "relation") continue;
    if (d.type === "number") {
      if (Number.isFinite(Number(said))) out[d.name] = Number(said);
    } else if (d.type === "boolean") {
      if (/^(true|yes|on|1)$/i.test(said)) out[d.name] = true;
      else if (/^(false|no|off|0)$/i.test(said)) out[d.name] = false;
    } else if (d.type === "date") {
      if (/^\d{4}-\d{2}-\d{2}$/.test(said)) out[d.name] = said;
    } else {
      out[d.name] = said;
    }
  }
  return out;
}
