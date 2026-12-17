// Identity fields: the fields other things match a record by.
//
// A machine's serial number is how a Bambu printer is linked to its record,
// how stock is charged to it and how the floor finds it. An edit that cuts it
// short breaks all of that and says nothing (2026-12-17: an autosave left
// "01S00D" where the serial was, and the link quietly stopped matching). So a
// field that something else depends on is declared an IDENTITY field: a page
// keeps it read-only until a person unlocks it and asks them to confirm the
// change, naming what depends on the old value; the assistant's edit is not
// blocked but its result says what no longer matches.
//
// The declaration lives in CODE, by the module that owns the field or depends
// on it, so a workspace made before it existed has it on the next request and
// no bundle copy can drift from another. A module that holds something keyed on
// the value also says WHAT (`dependents`): core never imports that module.
//
// Registered once at module load; read by the API (platform:update-fields, the
// identity-fields routes) and, through the routes, by every page.

/** Something that holds a record by the value of one of its identity fields. */
export interface IdentityDependent {
  /** Who holds it, as a person reads it: "P1P 2's Bambu link". */
  subject: string;
}

export interface IdentityFieldProvider {
  /** `<module>:<what>`: registering the same id again replaces it. */
  id: string;
  /** The base entity kind whose fields these are ("machines:machine"). */
  kind: string;
  /** The field names, native columns or custom fields. */
  fields: readonly string[];
  /** How a field is named after "uses this": { serial_number: "serial" }. Absent: the name, spelt out. */
  nouns?: Readonly<Record<string, string>>;
  /** What holds this record by the field's value now. Optional: a field with
   *  nothing keyed on it is still locked. Throwing is contained: an unreadable
   *  module never blocks an edit. */
  dependents?(args: { orgId: string; recordId: string; field: string; value: string }): Promise<readonly IdentityDependent[]>;
  /** What is wrong with this record's identity right now, as a sentence each
   *  ("the serial no longer matches its linked Bambu printer"): drawn on the
   *  record, so a broken identity is a problem and never a silence. */
  problems?(args: { orgId: string; recordId: string }): Promise<readonly string[]>;
}

const providers = new Map<string, IdentityFieldProvider>();

export function registerIdentityFields(provider: IdentityFieldProvider): void {
  providers.set(provider.id, provider);
}

/** For a test that registers its own and must leave none behind. */
export function clearIdentityFields(): void {
  providers.clear();
}

/** The identity field names of a base entity kind. */
export function identityFieldsOf(kind: string): string[] {
  const out = new Set<string>();
  for (const p of providers.values()) if (p.kind === kind) for (const f of p.fields) out.add(f);
  return [...out].sort();
}

const nounOf = (kind: string, field: string): string => {
  for (const p of providers.values()) if (p.kind === kind && p.nouns?.[field]) return p.nouns[field]!;
  return field.replace(/_/g, " ");
};

const text = (v: unknown): string => (v == null ? "" : String(v).trim());

/** What holds the record by this value, said for a person: "P1P 2's Bambu link uses this serial". */
export async function identityDependents(args: { orgId: string; kind: string; recordId: string; field: string; value: unknown }): Promise<{ subject: string; sentence: string }[]> {
  const value = text(args.value);
  if (!value) return [];
  const noun = nounOf(args.kind, args.field);
  const out: { subject: string; sentence: string }[] = [];
  for (const p of providers.values()) {
    if (p.kind !== args.kind || !p.fields.includes(args.field) || !p.dependents) continue;
    try {
      for (const d of await p.dependents({ orgId: args.orgId, recordId: args.recordId, field: args.field, value })) out.push({ subject: d.subject, sentence: `${d.subject} uses this ${noun}` });
    } catch {
      // A module that cannot answer must not block an edit.
    }
  }
  return out;
}

/** An identity field an update changed, and what it left unmatched. */
export interface IdentityChange {
  field: string;
  from: string | null;
  to: string | null;
  /** What held the old value and does not hold the new one. */
  no_longer_matching: string[];
  /** Said in one sentence for the person or assistant reading the result. */
  sentence: string;
}

/** A record's value for a field: its own column, else the custom field kept in its `metadata`. */
export function identityValueOf(record: Record<string, unknown>, field: string): unknown {
  if (record[field] !== undefined) return record[field];
  const bag = record.metadata;
  return bag && typeof bag === "object" ? (bag as Record<string, unknown>)[field] : undefined;
}

const same = (a: unknown, b: unknown) => text(a).toLowerCase() === text(b).toLowerCase();

/** The identity fields `after` changed from `before`, each with the links that
 *  held the old value and do not hold the new one. Empty when none changed. */
export async function identityChangesOf(args: { orgId: string; kind: string; recordId: string; before: Record<string, unknown>; after: Record<string, unknown> }): Promise<IdentityChange[]> {
  const out: IdentityChange[] = [];
  for (const field of identityFieldsOf(args.kind)) {
    const was = identityValueOf(args.before, field);
    const now = identityValueOf(args.after, field);
    if (text(was) === text(now)) continue;
    const held = await identityDependents({ orgId: args.orgId, kind: args.kind, recordId: args.recordId, field, value: was });
    const still = same(was, now) ? held : await identityDependents({ orgId: args.orgId, kind: args.kind, recordId: args.recordId, field, value: now });
    const keptBy = new Set(still.map((d) => d.subject));
    const broken = held.filter((d) => !keptBy.has(d.subject)).map((d) => d.subject);
    const noun = nounOf(args.kind, field);
    const lost = broken.length ? ` ${broken.join(" and ")} no longer matches: it used the old ${noun}.` : "";
    out.push({
      field,
      from: text(was) || null,
      to: text(now) || null,
      no_longer_matching: broken,
      sentence: `${field} is an identity field (other things find this record by it).${lost}`,
    });
  }
  return out;
}

/** What is wrong with a record's identity now, from every module that holds something keyed on it. */
export async function identityProblems(args: { orgId: string; kind: string; recordId: string }): Promise<string[]> {
  const out: string[] = [];
  for (const p of providers.values()) {
    if (p.kind !== args.kind || !p.problems) continue;
    try {
      out.push(...(await p.problems({ orgId: args.orgId, recordId: args.recordId })));
    } catch {
      // A module that cannot answer says nothing rather than something false.
    }
  }
  return out;
}
