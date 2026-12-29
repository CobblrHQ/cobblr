import type { CalendarEvent } from "@cobblr/platform-contract/calendar";
import { IMPLICIT_EXPOSABLE_PROPS } from "@cobblr/platform-contract/entity-metadata";
import { platform } from "@cobblr/platform-contract/platform-runtime";

export type PublishedFields = Record<string, string[]>;

/** A missing snapshot grants nothing, including when a new kind is installed. */
export function publicFieldPublished(snapshot: PublishedFields | null | undefined, kind: string, field: string, fieldId?: string): boolean {
  const name = field.replace(/^metadata\./, "");
  return snapshot?.[kind]?.includes(name) === true && (!fieldId || snapshot[kind]!.includes(`@${name}:${fieldId}`));
}

export function publishedRecordFields(fields: Record<string, unknown>, snapshot: PublishedFields | null | undefined, kind: string, customIds: ReadonlyMap<string, string> = new Map()): Record<string, unknown> {
  const allowed = (name: string) => publicFieldPublished(snapshot, kind, name, customIds.get(name));
  const kept = Object.fromEntries(Object.entries(fields).filter(([name]) => allowed(name)));
  const metadata = fields.metadata;
  if (metadata && typeof metadata === "object" && !Array.isArray(metadata)) {
    kept.metadata = Object.fromEntries(Object.entries(metadata).filter(([name]) => allowed(name)));
  }
  return kept;
}

/** Capture definitions, including fields with no values yet, never a live wildcard. */
export async function capturePublicFields(orgId: string): Promise<PublishedFields> {
  const snapshot: PublishedFields = { ...platform().calendar.publicationFields?.() };
  for (const kind of await platform().entities.listKindsForOrg(orgId)) {
    const custom = await platform().entities.fieldsFor(orgId, kind.id);
    snapshot[kind.id] = [...new Set([
      ...(snapshot[kind.id] ?? []),
      ...IMPLICIT_EXPOSABLE_PROPS,
      "id", "name", "title", "created_at", "updated_at", "image_path", "location_name", "instance",
      ...kind.fields.flatMap((f) => [f.name, `${f.name}_label`]),
      ...custom.flatMap((f) => [f.name, `${f.name}_label`]),
      ...[...publicationCustomIds(custom)].map(([name, id]) => `@${name}:${id}`),
    ])];
  }
  return snapshot;
}

export function publicationNames(entries: readonly string[]): string[] {
  return entries.filter((entry) => !entry.startsWith("@"));
}

export function publicationFieldId(entries: readonly string[], name: string): string | undefined {
  const prefix = `@${name}:`;
  return entries.find((entry) => entry.startsWith(prefix))?.slice(prefix.length);
}

export function publicationGrant(available: readonly string[], chosen: readonly string[]): string[] {
  const companions = chosen.filter((name) => {
    const labelId = publicationFieldId(available, `${name}_label`);
    return !labelId || labelId === publicationFieldId(available, name);
  }).map((name) => `${name}_label`);
  const names = [...new Set([...chosen, ...companions])];
  return available.filter((entry) => names.includes(entry) || names.some((name) => entry.startsWith(`@${name}:`)));
}

export function publicCalendarEvents(events: readonly CalendarEvent[], snapshot: PublishedFields | null | undefined): CalendarEvent[] {
  return events.filter((event) => event.publication && publicFieldPublished(snapshot, event.publication.kind, event.publication.field, event.publication.fieldId)).map((event) => {
    const origin = event.publication!;
    if (!origin.locationFields?.some((field) => !publicFieldPublished(snapshot, origin.kind, field, origin.locationFieldIds?.[field]))) return event;
    const { location: _location, geo: _geo, ...kept } = event;
    return kept;
  });
}

/** Guest definition lists name only fields that their portal publishes. */
export function projectPublicDefinitions(value: unknown, snapshot: PublishedFields | null | undefined): unknown {
  if (Array.isArray(value)) return value.map((entry) => projectPublicDefinitions(entry, snapshot)).filter((entry) => entry !== undefined);
  if (!value || typeof value !== "object") return value;
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return value;
  const row = value as Record<string, unknown>;
  if (typeof row.name === "string" && typeof row.type === "string" && typeof row.display_label === "string") {
    const kinds = typeof row.entity_kind === "string" ? [row.entity_kind] : Object.keys(snapshot ?? {});
    if (!kinds.some((kind) => publicFieldPublished(snapshot, kind, row.name as string, typeof row.id === "string" ? row.id : undefined))) return undefined;
  }
  const out = Object.fromEntries(Object.entries(row).map(([key, item]) => [key, projectPublicDefinitions(item, snapshot)]));
  if (typeof row.id === "string" && row.id.includes(":") && Array.isArray(row.fields)) {
    out.fields = row.fields.filter((field: { name: string; id?: string }) => publicFieldPublished(snapshot, row.id as string, field.name, field.id));
  }
  return out;
}

export interface PublicFieldBootstrap {
  kinds: PublishedFields;
  custom_ids: string[];
}

/** The migration captured this before registry sync or bundle reconciliation. */
export function legacyPublicFields(current: PublishedFields, bootstrap: PublicFieldBootstrap | null | undefined): PublishedFields {
  if (!bootstrap) return current;
  const ids = new Set(bootstrap.custom_ids);
  return Object.fromEntries(Object.entries(current).map(([kind, entries]) => {
    const old = new Set(bootstrap.kinds[kind] ?? []);
    const approved = publicationNames(entries).filter((name) => {
      const id = publicationFieldId(entries, name);
      return id ? ids.has(id) : old.has(name);
    });
    return [kind, publicationGrant(entries, approved)];
  }));
}

export function publicationCustomId(fields: readonly { name: string; id?: string }[], field: string): string | undefined {
  const name = field.replace(/^metadata\./, "");
  return (fields.find((f) => f.name === name) ?? fields.find((f) => f.name === name.replace(/_label$/, "")))?.id;
}

export function publicationCustomIds(fields: readonly { name: string; id?: string }[]): Map<string, string> {
  const ids = new Map<string, string>();
  for (const f of fields) if (f.id) ids.set(f.name, f.id);
  for (const f of fields) if (f.id && !ids.has(`${f.name}_label`)) ids.set(`${f.name}_label`, f.id);
  return ids;
}
