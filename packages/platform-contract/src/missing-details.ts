// What Cobblr can fill in on records already filed, as the list, the record's
// page and the assistant all read it (core-scan works it out).
//
// Buildless subpath: no relative import of a sibling.

import { countOf, type CountWords } from "@cobblr/platform-contract/plural";
import type { WebFactSource } from "@cobblr/platform-contract/web-fact";

export const FILL_MISSING_DETAILS = "core-scan:fill-missing-details";
export const LEAVE_MISSING_DETAILS = "core-scan:leave-missing-details";

/** One value for one empty field, with the site it came from. */
export interface MissingDetail {
  field: string;
  label: string;
  unit: string | null;
  value: string | number;
  web: WebFactSource;
}

export interface RecordMissingDetails {
  id: string;
  kind: string;
  title: string;
  url: string | null;
  details: MissingDetail[];
}

/** What a list says above its rows. */
export interface ListMissingDetails {
  kind: string;
  /** What one thing in the list is called. */
  noun: string;
  records: number;
  details: number;
  /** Records still being looked up. */
  looking_up: number;
}

export interface MissingDetailsReview {
  records: RecordMissingDetails[];
  /** Records with something to fill in beyond the ones here. */
  more: number;
}

/** A value a person ticked, as they saw it: one that has changed since is not
 *  what they agreed to. */
export interface PickedDetail {
  record_id: string;
  field: string;
  value: string | number;
}

/** The picks as one lookup: what was ticked for this field, or undefined. */
export function pickedOf(picks: readonly PickedDetail[]): (recordId: string, field: string) => string | number | undefined {
  const byField = new Map(picks.map((p) => [`${p.record_id} ${p.field}`, p.value]));
  return (recordId, field) => byField.get(`${recordId} ${field}`);
}

export const detailsOf = (records: readonly Pick<RecordMissingDetails, "details">[]): number => records.reduce((n, r) => n + r.details.length, 0);

/** "14 missing details on 6 bottles". */
export function missingDetailsWords(details: number, records: number, noun: string | CountWords): string {
  return `${countOf(details, "missing detail")} on ${countOf(records, noun)}`;
}

/** What is said while more is still looked up, or null when nothing is. */
export function stillLookingWords(lookingUp: number, noun: string | CountWords): string | null {
  return lookingUp > 0 ? `${countOf(lookingUp, noun)} ${lookingUp === 1 ? "is" : "are"} still being looked up. New scans go first.` : null;
}

/** A value as a person reads it: "14.5 %", "Napa Valley". */
export const detailWords = (d: Pick<MissingDetail, "value" | "unit">): string => (d.unit?.trim() ? `${d.value} ${d.unit.trim()}` : String(d.value));
