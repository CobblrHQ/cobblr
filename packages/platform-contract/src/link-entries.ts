// Dated entries: a list of plain records about another record, shown by date
// (a service record, a treatment log, a list of changes). A bundle declares it
// on a table's link (`links[].entries`); the platform reads it on the record it
// is about and writes it with records:add-entry. Nothing here knows what the
// entries are about.

import { z } from "zod";

export const LinkEntriesSchema = z.object({
  /** The heading over the entries on the record they are about. */
  title: z.string().min(1).max(60),
  /** What the button that writes one says. */
  add: z.string().min(1).max(60),
  /** The list's date field: the day it happened. */
  date: z.string().min(1).max(80),
  /** The list's choice field: what sort of entry it is. */
  type: z.string().min(1).max(80),
  /** Fields printed under an entry when they have a value. */
  show: z.array(z.string().min(1).max(80)).max(8).default([]),
});
export type LinkEntries = z.infer<typeof LinkEntriesSchema>;

export interface EntryLinkDecl {
  kind: string;
  to: string[];
  entries?: LinkEntries;
}

/** The metadata key on an entry an automation wrote. */
export const WRITTEN_BY_ITSELF = "_written_by_itself";

export interface EntryField {
  name: string;
  type: string;
  choices?: readonly string[] | null;
}

/** What is wrong with a table's `entries` declarations, in words. */
export function entryDeclarationProblems(table: {
  module: string;
  instance_name: string;
  links?: readonly EntryLinkDecl[] | null;
  field_defs?: readonly EntryField[];
}): string[] {
  const out: string[] = [];
  const fields = new Map((table.field_defs ?? []).map((f) => [f.name, f]));
  const where = `The list "${table.instance_name}"`;
  for (const link of table.links ?? []) {
    const e = link.entries;
    if (!e) continue;
    if (table.module !== "records") {
      out.push(`${where} is not a list of records, so its link "${link.kind}" cannot hold dated entries. Only a records list can.`);
      continue;
    }
    const need = (name: string, as: string) => {
      const f = fields.get(name);
      if (!f) out.push(`${where} has no field "${name}", which its entries use as ${as}. Declare it on this list.`);
      return f;
    };
    const date = need(e.date, "the date");
    if (date && date.type !== "date") out.push(`${where} uses "${e.date}" as the date of an entry, but it is not a date field.`);
    const type = need(e.type, "the type");
    if (type && !type.choices?.length) out.push(`${where} uses "${e.type}" as the type of an entry, but it is not a field with choices.`);
    for (const name of e.show) need(name, "a field to show");
  }
  return out;
}

/** Whether `subject` is one of the records a link's `to` names: a module kind
 *  ("machines:machine") or one table of it by name ("3d-printers"). Answers the
 *  kind to store the link under, or null. */
export async function entrySubjectKind(
  to: readonly string[],
  subject: { kind: string; id: string },
  read: { baseKind(kind: string): Promise<string>; exists(kind: string, id: string): Promise<boolean> },
): Promise<string | null> {
  const base = await read.baseKind(subject.kind);
  for (const t of to) {
    if (t.includes(":") && !t.endsWith(":item")) {
      if (t === base && (await read.exists(subject.kind, subject.id))) return base;
      continue;
    }
    const table = t.includes(":") ? t : `${t}:item`;
    if (await read.exists(table, subject.id)) return table;
  }
  return null;
}

export interface EntryRow {
  day: string;
  /** When it was written, ISO. */
  written_at: string;
  by_itself: boolean;
}

/** Newest first: by the day it happened, then by when it was written. */
export function newestFirst(a: EntryRow, b: EntryRow): number {
  return b.day.localeCompare(a.day) || b.written_at.localeCompare(a.written_at);
}

/** Whether an entry counts as changed since a day, or since a moment on it. An
 *  entry on the day itself counts, since a person writes a day and not a time;
 *  one an automation wrote has a true time and is held to it. */
export function changedSince(e: EntryRow, since: { day: string; at?: string | null }): boolean {
  if (e.day > since.day) return true;
  if (e.day < since.day) return false;
  return !(since.at && e.by_itself && e.written_at < since.at);
}

/** What GET /pairings/entries answers. */
export interface EntriesAnswer {
  lists: Array<{
    /** The table's name; its records' kind is `<instance>:item`. */
    instance: string;
    relationship: string;
    title: string;
    add: string;
    date_field: string;
    type_field: string;
    types: string[];
    show: string[];
  }>;
  items: Array<
    EntryRow & {
      id: string;
      kind: string;
      instance: string;
      pairing_id: string;
      title: string;
      type: string | null;
      fields: Array<{ name: string; label: string; type: string; value: unknown }>;
      written_by: string | null;
    }
  >;
  moments: Array<{ id: string; label: string; day: string; at: string }>;
}

export type EntryList = EntriesAnswer["lists"][number];
