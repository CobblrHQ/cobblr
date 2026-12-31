// A field's value found on the public web, and what a person is told about it.
//
// A value nobody read off the thing says where it came from: the site, the
// link, and, when the sites disagreed, what the others said. One reading of
// that stamp, for the inbox card, the filed record and the assistant.
//
// Buildless subpath: no runtime import of a sibling.

import type { FieldProvenance } from "@cobblr/platform-contract/acquisition-source";

/** `FieldProvenance.from` of a value research found. */
export const WEB_FACT_FROM = "web";

/** The site a researched value came from, on its provenance stamp. */
export interface WebFactSource {
  /** The site as a person reads it: "bevmo.com". */
  host: string;
  /** The page, http or https. */
  url: string;
  /** What the page said, in its own words. */
  words?: string;
  /** What other sites said instead, when they did not agree. */
  others?: Array<{ value: string; host: string }>;
}

/** The web source a stamp carries, or null when the value did not come from
 *  the web (or its link is not one a person can safely open). */
export function webFactOf(stamp: FieldProvenance | null | undefined): WebFactSource | null {
  if (!stamp || stamp.by !== "inference" || stamp.from !== WEB_FACT_FROM) return null;
  const w = stamp.web;
  if (!w || typeof w.host !== "string" || !w.host || typeof w.url !== "string" || !/^https?:\/\//i.test(w.url)) return null;
  return w;
}

/** The stamp of a value research found. */
export function webFactStamp(source: WebFactSource, at: string = new Date().toISOString()): FieldProvenance {
  return { by: "inference", from: WEB_FACT_FROM, at, web: source };
}

/** What to say after the site's name when the sites disagreed, or null when
 *  they did not: "Check the label: other sites say 14.1 %." */
export function webFactDoubt(source: WebFactSource, unit?: string | null): string | null {
  const said = [...new Set((source.others ?? []).map((o) => String(o.value)))];
  if (!said.length) return null;
  const u = unit?.trim() ? ` ${unit.trim()}` : "";
  const list = said.map((v) => `${v}${u}`);
  const joined = list.length === 1 ? list[0]! : `${list.slice(0, -1).join(", ")} and ${list[list.length - 1]}`;
  return `Check the label: other sites say ${joined}.`;
}

/** The roles a photo of the label answers and nothing else can: the year a
 *  unit was made differs from one unit of a product to the next. */
export const LABEL_ONLY_ROLES: ReadonlySet<string> = new Set(["year-made"]);

/** The fields to ask a photo of the label for: they have such a role and are
 *  still empty. */
export function labelPhotoAsks<F extends { name: string; field_role?: string | null }>(fields: readonly F[], values: Readonly<Record<string, unknown>>): F[] {
  return fields.filter((f) => {
    const v = values[f.name];
    return !!f.field_role && LABEL_ONLY_ROLES.has(f.field_role) && (v === undefined || v === null || v === "");
  });
}
