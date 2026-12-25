// The dated entries about one record (link-entries.ts): the lists that declare
// entries about it, what they hold for it, and the moments to filter from. The
// record's page and the assistant both read this.

import { platform } from "@cobblr/platform-contract";
import {
  changedSince,
  entrySubjectKind,
  newestFirst,
  WRITTEN_BY_ITSELF,
  type EntriesAnswer,
  type EntryList,
  type EntryLinkDecl,
} from "@cobblr/platform-contract/link-entries";
import { fieldDay } from "@cobblr/platform-contract/field-day";
import { recordMomentsFor } from "@cobblr/platform-contract/record-moments";
import { meta } from "../db/meta.js";
import { enabledActionOwners } from "./actions.js";
import { listOverrides } from "./entity-kind-overrides.js";
import { lookup, lookupMany, resolveKind } from "./entities.js";
import { listInstances } from "./instances.js";
import { recordKindSpellings } from "./record-kind-spellings.js";

const MOST = 500;

export interface EntriesAsked {
  kind: string;
  id: string;
  /** A day (YYYY-MM-DD), or a moment by its id or its words. */
  since?: string | null;
  type?: string | null;
  viewer: { userId?: string; role?: string; assistant?: boolean };
}

export type EntriesRead = { ok: true; answer: EntriesAnswer } | { ok: false; status: number; code: string; message: string };

export async function readEntries(orgId: string, asked: EntriesAsked): Promise<EntriesRead> {
  const empty: EntriesAnswer = { lists: [], items: [], moments: [] };
  // A guest reads what the portal pins, never a list through another record.
  if (asked.viewer.role === "guest") return { ok: true, answer: empty };
  // Only a bundle's validated declarations are here (validateBundle), each on
  // a table of one module: the table has to be there and its module on.
  const on = await enabledActionOwners(orgId);
  const tables = new Set((await listInstances(orgId)).filter((i) => on.has(i.module_name)).map((i) => `${i.module_name}:${i.instance_name}`));
  const declared: Array<{ instance: string; link: Required<Pick<EntryLinkDecl, "entries">> & EntryLinkDecl }> = [];
  for (const o of await listOverrides(orgId)) {
    if (o.target_kind !== "instance" || !tables.has(String(o.target_id))) continue;
    const instance = String(o.target_id).split(":")[1]!;
    for (const link of ((o.config ?? {}) as { links?: EntryLinkDecl[] | null }).links ?? []) {
      if (link.entries) declared.push({ instance, link: { ...link, entries: link.entries } });
    }
  }
  if (!declared.length) return { ok: true, answer: empty };

  const read = {
    baseKind: async (k: string) => (await resolveKind(orgId, k)).base,
    exists: async (k: string, id: string) => !!(await lookup(orgId, k, id, asked.viewer)),
  };
  const about = [];
  for (const d of declared) {
    if (await entrySubjectKind(d.link.to, asked, read)) about.push(d);
  }
  if (!about.length) return { ok: true, answer: empty };

  const lists: EntryList[] = [];
  const defsOf = new Map<string, Awaited<ReturnType<ReturnType<typeof platform>["entities"]["fieldsFor"]>>>();
  for (const { instance, link } of about) {
    const defs = await platform().entities.fieldsFor(orgId, `${instance}:item`);
    defsOf.set(instance, defs);
    const e = link.entries;
    lists.push({
      instance,
      relationship: link.kind,
      title: e.title,
      add: e.add,
      date_field: e.date,
      type_field: e.type,
      types: [...(defs.find((f) => f.name === e.type)?.choices ?? [])],
      show: e.show,
    });
  }

  const spellings = await recordKindSpellings(orgId, asked.kind);
  const links = await meta
    .selectFrom("entity_pairings")
    .select(["id", "source_id", "source_kind", "relationship_kind", "created_by", "created_at"])
    .where("org_id", "=", orgId)
    .where("target_id", "=", asked.id)
    .where("relationship_kind", "in", [...new Set(about.map((a) => a.link.kind))])
    .orderBy("created_at", "desc")
    .limit(MOST)
    .execute();
  // A link made from a search hit names the entry by its module's kind.
  const sources = new Map<EntryList, string[]>();
  for (const x of lists) sources.set(x, [`${x.instance}:item`, (await resolveKind(orgId, `${x.instance}:item`)).base]);
  const mine = links.flatMap((l) =>
    lists.filter((x) => x.relationship === l.relationship_kind && sources.get(x)!.includes(l.source_kind)).map((x) => ({ link: l, list: x })),
  );
  const found = await lookupMany(orgId, mine.map((m) => ({ kind: `${m.list.instance}:item`, id: m.link.source_id })), asked.viewer);
  const byRef = new Map(found.map((f) => [`${f.kind}:${f.id}`, f]));

  const writers = [...new Set(links.map((l) => l.created_by).filter((u): u is string => !!u))];
  const names = new Map(
    writers.length
      ? (await meta.selectFrom("users").select(["id", "display_name"]).where("id", "in", writers).execute()).map((u) => [u.id, u.display_name])
      : [],
  );

  const items: EntriesAnswer["items"] = [];
  const seen = new Set<string>();
  for (const { link, list } of mine) {
    const kind = `${list.instance}:item`;
    const entry = byRef.get(`${kind}:${link.source_id}`);
    if (!entry || seen.has(`${kind}:${entry.id}`)) continue;
    seen.add(`${kind}:${entry.id}`);
    const bag = ((entry.fields as { metadata?: unknown }).metadata ?? {}) as Record<string, unknown>;
    const written_at = new Date(link.created_at).toISOString();
    const by_itself = bag[WRITTEN_BY_ITSELF] === true;
    const day = fieldDay(bag[list.date_field]) ?? (await platform().accounts.dayFor(asked.viewer.userId ?? null, { now: new Date(written_at) }));
    const type = typeof bag[list.type_field] === "string" && bag[list.type_field] ? (bag[list.type_field] as string) : null;
    const defs = defsOf.get(list.instance)!;
    items.push({
      id: entry.id,
      kind,
      instance: list.instance,
      pairing_id: link.id,
      title: entry.title,
      day,
      written_at,
      by_itself,
      written_by: by_itself || !link.created_by ? null : (names.get(link.created_by) ?? null),
      type,
      fields: list.show.flatMap((name) => {
        const value = bag[name];
        const def = defs.find((f) => f.name === name);
        return value === undefined || value === null || value === "" || !def ? [] : [{ name, label: def.display_label, type: def.type, value }];
      }),
    });
  }
  items.sort(newestFirst);

  const base = (await resolveKind(orgId, asked.kind)).base;
  const moments: EntriesAnswer["moments"] = [];
  for (const m of recordMomentsFor([base, ...spellings])) {
    if (!on.has(m.id.split(":")[0]!)) continue;
    const at = await m.at(orgId, asked.id);
    if (!at) continue;
    moments.push({ id: m.id, label: m.label, at: at.toISOString(), day: await platform().accounts.dayFor(asked.viewer.userId ?? null, { now: at }) });
  }

  let shown = items;
  if (asked.type) {
    const want = asked.type.trim().toLowerCase();
    shown = shown.filter((i) => i.type?.toLowerCase() === want);
  }
  if (asked.since) {
    const since = asked.since.trim();
    let from: { day: string; at?: string };
    if (/^\d{4}-\d{2}-\d{2}$/.test(since)) from = { day: since };
    else {
      const m = moments.find((x) => x.id === since || x.label.toLowerCase() === since.toLowerCase());
      // Never an empty list: that would say nothing changed.
      if (!m) {
        const offered = moments.map((x) => `"${x.label}"`).join(", ");
        return {
          ok: false,
          status: 404,
          code: "no_such_moment",
          message: `There is no "${since}" on record for this one. Use a date (YYYY-MM-DD)${offered ? ` or ${offered}` : ""}.`,
        };
      }
      from = { day: m.day, at: m.at };
    }
    shown = shown.filter((i) => changedSince(i, from));
  }
  return { ok: true, answer: { lists, items: shown, moments } };
}
