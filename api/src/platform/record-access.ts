// Who is reading, for the row policies in record-access-sql.ts.
//
// The reader is decided once, here, from the request a query runs in. Code
// outside a request is the api itself and reads everything; inside one, a
// request nobody signed in to is an outsider, so a public door written next
// year starts out seeing no restricted record rather than all of them.
//
// SWEEPS EVERY BOOT: only workspaces that restrict or label a record are opened, and what a release covers changes under a mark.
import { AsyncLocalStorage } from "node:async_hooks";
import type { PoolClient } from "pg";
import { sql, type Kysely } from "kysely";
import type { AudienceChoice, PdfStamper, PlatformRecordAccess, RecordLabel, RecordRef } from "@cobblr/platform-contract/record-access";
import { platform } from "@cobblr/platform-contract";
import { ORG_ROLES } from "@cobblr/platform-contract/org-roles";
import { currentActor, currentAutomaticOrg, currentWorkspace, workspaceFieldRead, currentRequestScope, forgetPerRequest, perRequest } from "../lib/request-context.js";
import { meta } from "../db/meta.js";
import { ASSISTANT, EXTERNAL_AI, installRecordPolicies, OUTSIDE, OWNER, READER_SETTING } from "./record-access-sql.js";

/** null: the api itself, which reads everything. */
type Reader = string | null;
const override = new AsyncLocalStorage<{ reader: Reader }>();
const ACTIVE = "record-access:on:";
const READER = "record-access:reader:";

/** Work the api does for itself inside someone's request (a backup, putting
 *  the policies on), which must see every record. */
export function asWorkspaceItself<T>(fn: () => T): T {
  return override.run({ reader: null }, fn);
}

/** Work whose answer goes outside the workspace: a public page, a share. */
export function asOutsider<T>(fn: () => T): T {
  return override.run({ reader: OUTSIDE }, fn);
}

/** Has this workspace restricted or labelled anything yet? */
export function recordAccessOn(orgId: string): Promise<boolean> {
  return perRequest(`${ACTIVE}${orgId}`, async () => {
    const row = await meta.selectFrom("orgs").select("record_access_on").where("id", "=", orgId).executeTakeFirst();
    return !!row?.record_access_on;
  });
}

/** withTenant has just read the workspace's row and the person's role: say so
 *  here, so an ordinary request asks nothing more. `userId` is who the request
 *  reads AS, which under a support session is not who sent it. */
export function noteReader(orgId: string, on: boolean, who: { userId: string; role: string; outside?: boolean; privateLists?: boolean }): void {
  const scope = currentRequestScope();
  if (!scope) return;
  scope.workspaceId = orgId;
  scope.memo.set(`${ACTIVE}${orgId}`, Promise.resolve(on));
  scope.memo.set(`record-access:lists:${orgId}`, Promise.resolve(!!who.privateLists));
  if (!on) return;
  scope.memo.delete(`${READER}${orgId}`);
  void perRequest(`${READER}${orgId}`, () => readerFor(orgId, who.userId, { role: who.role, outside: who.outside, assistant: !!currentActor()?.assistant })).catch(() => undefined);
}

async function readerFor(orgId: string, userId: string, o: { role?: string; outside?: boolean; assistant?: boolean } = {}): Promise<Reader> {
  const role = o.role ?? (await meta.selectFrom("org_memberships").select("role").where("org_id", "=", orgId).where("user_id", "=", userId).executeTakeFirst())?.role;
  if (!role) return OUTSIDE;
  const outside = o.outside || role === "guest";
  if (`r:${role}` === OWNER && !outside && !o.assistant) return null;
  const custom = await meta.selectFrom("workspace_role_assignments").select("role_id").where("org_id", "=", orgId).where("user_id", "=", userId).execute();
  return [`r:${role}`, `u:${userId}`, ...custom.map((c) => `c:${c.role_id}`), ...(outside ? [OUTSIDE] : []), ...(o.assistant ? [ASSISTANT] : [])].join(",");
}

/** The reader the current code runs for, or null when it may see everything. */
export async function currentReader(orgId: string): Promise<Reader> {
  const set = override.getStore();
  if (set && set.reader === null) return null;
  if (!set && !currentRequestScope()) return null;
  if (!(await recordAccessOn(orgId))) return null;
  if (set) return set.reader;
  return perRequest(`${READER}${orgId}`, () => {
    const actor = currentActor();
    return actor ? readerFor(orgId, actor.userId, { assistant: !!actor.assistant }) : Promise.resolve(OUTSIDE);
  });
}

/** Session settings belong to the checkout, including the system reader. */
export async function readAsCurrent(orgId: string, client: PoolClient): Promise<void> {
  await client.query("select set_config($1, $2, false)", [READER_SETTING, (await currentReader(orgId)) ?? ""]);
}

async function workspaceDb(orgId: string) {
  const { getTenantDb } = await import("../db/tenant.js");
  return getTenantDb(orgId);
}

async function hiddenIds(orgId: string, reader: Reader, among?: readonly string[]): Promise<Set<string>> {
  if (reader === null || (among && among.length === 0)) return new Set();
  return asWorkspaceItself(async () => {
    const db = await workspaceDb(orgId);
    const rows = among
      ? await sql<{ id: string }>`select id from cobblr_hidden_candidates(${reader}, ${[...new Set(among)]}::text[]) id`.execute(db)
      : await sql<{ id: string }>`select h as id from cobblr_hidden_records(${reader}) h`.execute(db);
    return new Set(rows.rows.map((r) => r.id));
  });
}

/** Explicit rules, labels and list names only; membership is checked by candidate. */
export async function hiddenFromThisRequest(orgId: string): Promise<ReadonlySet<string>> {
  const reader = await currentReader(orgId);
  if (reader === null) return new Set();
  return perRequest(`record-access:hidden:${orgId}:${reader}`, () => hiddenIds(orgId, reader));
}

export const hiddenFrom: PlatformRecordAccess["hiddenFrom"] = async (orgId, userId, ids) => {
  if (!ids.length || !(await recordAccessOn(orgId))) return new Set();
  return hiddenIds(orgId, await readerFor(orgId, userId), ids);
};

export const heldInside: PlatformRecordAccess["heldInside"] = async (orgId, ids) => {
  if (!ids.length || !(await recordAccessOn(orgId))) return new Set();
  return hiddenIds(orgId, OUTSIDE, ids);
};

/** Which of these ids no model outside this server may be shown. */
export async function keptFromAssistants(orgId: string, ids: readonly string[]): Promise<Set<string>> {
  if (!ids.length || !(await recordAccessOn(orgId))) return new Set();
  return hiddenIds(orgId, `${OWNER},${ASSISTANT},${EXTERNAL_AI}`, ids);
}

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
/** A picture or a document sent as base64 names no record and is megabytes. */
const LONGEST_READ = 200_000;

function idsIn(v: unknown, out: Set<string>, depth = 0): void {
  if (depth > 12 || v === null || v === undefined) return;
  if (typeof v === "string") {
    if (v.length <= LONGEST_READ) for (const m of v.matchAll(UUID)) out.add(m[0].toLowerCase());
  } else if (Array.isArray(v)) v.forEach((x) => idsIn(x, out, depth + 1));
  else if (typeof v === "object" && !Buffer.isBuffer(v)) for (const x of Object.values(v)) idsIn(x, out, depth + 1);
}

/** withTenant says which records the request itself names, so a model call
 *  deep inside it knows what it is about. */
export function noteNamedRecords(url: string, body: unknown): void {
  const scope = currentRequestScope();
  if (!scope) return;
  scope.named ??= new Set();
  idsIn(url, scope.named);
  idsIn(body, scope.named);
}

/** Every record a model call is about: named by its input, by its source, or
 *  by the request that made it. */
export function recordsNamedIn(call: { input: unknown; source?: unknown }): string[] {
  const out = new Set<string>(currentRequestScope()?.named ?? []);
  idsIn(call.input, out);
  idsIn(call.source, out);
  return [...out];
}

export const labelsOf: PlatformRecordAccess["labelsOf"] = async (orgId, ids) => {
  const out = new Map<string, RecordLabel[]>();
  if (!ids.length || !(await recordAccessOn(orgId))) return out;
  const db = await workspaceDb(orgId);
  const { rows } = await sql<RecordLabel & { record_id: string }>`
    select m.record_id, l.id, l.name, l.banner, l.handling, l.color
      from core_record_access_marks m join core_record_access_labels l on l.id = m.label_id
     where m.record_id = any(${[...new Set(ids)]}::text[]) order by l.position, l.name`.execute(db);
  for (const { record_id, ...label } of rows) out.set(record_id, [...(out.get(record_id) ?? []), label]);
  return out;
};

export const logExport: PlatformRecordAccess["logExport"] = async (orgId, refs, what) => {
  const labels = await labelsOf(orgId, refs.map((r) => r.id));
  const labelled = [...new Map(refs.map((r) => [r.id, r])).values()].filter((r) => labels.has(r.id));
  if (!labelled.length) return;
  const { lookupMany } = await import("./entities.js");
  const titles = new Map((await lookupMany(orgId, labelled.map((r) => ({ kind: r.kind, id: r.id })))).map((e) => [e.id, e.title]));
  const userId = currentActor()?.userId ?? null;
  const user = userId ? await meta.selectFrom("users").select("display_name").where("id", "=", userId).executeTakeFirst() : null;
  await writeExports(orgId, labelled.map((r) => ({ ...r, title: titles.get(r.id) ?? "A record", labels: labels.get(r.id)!.map((l) => l.name) })), { ...what, userId, userName: user?.display_name ?? null });
};

async function writeExports(orgId: string, rows: Array<RecordRef & { title: string; labels: string[] }>, who: { how: string; detail?: string; userId: string | null; userName: string | null }): Promise<void> {
  await asWorkspaceItself(async () => {
    const db = await workspaceDb(orgId);
    await sql`insert into core_record_access_exports (record_id, record_kind, record_title, label_names, user_id, user_name, how, detail)
      values ${sql.join(rows.map((r) => sql`(${r.id}, ${r.kind}, ${r.title}, ${r.labels}::text[], ${who.userId}, ${who.userName}, ${who.how}, ${who.detail ?? null})`))}`.execute(db);
  });
}

let stampPdf: PdfStamper | null = null;
export const registerPdfStamper: PlatformRecordAccess["registerPdfStamper"] = (stamp) => {
  stampPdf = stamp;
};

export const pdfLeaves: PlatformRecordAccess["pdfLeaves"] = async (orgId, refs, pdf, what) => {
  const byRecord = await labelsOf(orgId, refs.map((r) => r.id));
  if (!byRecord.size) return pdf;
  const labels = [...new Map([...byRecord.values()].flat().map((l) => [l.id, l])).values()];
  if (!stampPdf) throw new Error("A labelled record cannot be printed: the part that adds its banner is not loaded.");
  const stamped = await stampPdf(pdf, labels);
  await logExport(orgId, refs, what);
  return stamped;
};

export const audienceChoices: PlatformRecordAccess["audienceChoices"] = async (orgId) => {
  const [custom, people] = await Promise.all([
    meta.selectFrom("workspace_roles").select(["id", "name"]).where("org_id", "=", orgId).orderBy("name").execute(),
    meta.selectFrom("org_memberships as m").innerJoin("users as u", "u.id", "m.user_id").select(["u.id", "u.display_name"]).where("m.org_id", "=", orgId).orderBy("u.display_name").execute(),
  ]);
  const roles: AudienceChoice[] = ORG_ROLES.filter((r) => `r:${r}` !== OWNER).map((r) => ({ principal: `r:${r}`, label: `Every ${r}`, group: "role" }));
  return [
    ...roles,
    ...custom.map((c): AudienceChoice => ({ principal: `c:${c.id}`, label: c.name, group: "custom_role" })),
    ...people.map((p): AudienceChoice => ({ principal: `u:${p.id}`, label: p.display_name, group: "person" })),
  ];
};

export const isAmong: PlatformRecordAccess["isAmong"] = async (orgId, userId, audience) => {
  const reader = await readerFor(orgId, userId);
  if (reader === null) return true;
  const who = new Set(reader.split(","));
  return audience.some((a) => who.has(a));
};

/** Refuse work that would take a record out of the workspace when it, or a
 *  label on it, says it stays. */
export async function heldInsideWords(orgId: string, ids: readonly string[]): Promise<string | null> {
  const held = await heldInside(orgId, ids);
  if (!held.size) return null;
  return `${held.size === 1 ? "This record is" : "These records are"} restricted or carry a sensitivity label that keeps them in this workspace, so nothing was sent.`;
}

/** Put the policies on this workspace's tables and say it uses them. The
 *  policies first: a workspace that says yes always has them. */
export async function turnOnRecordAccess(orgId: string, options: { lists?: boolean } = {}): Promise<void> {
  if (options.lists) {
    await meta.updateTable("orgs").set({ private_lists_on: true }).where("id", "=", orgId).where("private_lists_on", "=", false).execute();
    forgetPerRequest((key) => key === `record-access:lists:${orgId}`);
  }
  await refreshRecordPolicies(orgId);
  await meta.updateTable("orgs").set({ record_access_on: true }).where("id", "=", orgId).where("record_access_on", "=", false).execute();
  forgetPerRequest((k) => k.startsWith("record-access:"));
}

export async function refreshRecordPolicies(orgId: string): Promise<string[]> {
  return asWorkspaceItself(async () => {
    const { getTenantPool } = await import("../db/tenant.js");
    return (await installRecordPolicies(await getTenantPool(orgId), await privateListsOn(orgId))).changed;
  });
}

/** After migrations: a table that is new gets its policy before anyone reads it. */
export async function coverNewTables(orgId: string): Promise<void> {
  const row = await meta.selectFrom("orgs").select("record_access_on").where("id", "=", orgId).executeTakeFirst();
  if (row?.record_access_on) await refreshRecordPolicies(orgId);
}

/** PERMANENT RECONCILE: a release that covers a table it did not cover before
 *  reaches the workspaces that already restrict something. One already right
 *  costs a few catalogue reads and takes no lock.
 *  BORN WITH: turnOnRecordAccess, which puts the policies on with the first
 *  restriction, and coverNewTables after every migration. */
export function registerRecordPoliciesSweep(): void {
  // SAYS-WHY: puts the rule a person already set on tables a release added; it changes no record and decides nothing new.
  platform().sweeps.register({
    name: "platform.record-policies",
    everyMs: 6 * 60 * 60_000,
    candidates: async (orgIds) => {
      if (!orgIds.length) return [];
      const rows = await meta.selectFrom("orgs").select("id").where("id", "in", orgIds).where("record_access_on", "=", true).execute();
      return rows.map((r) => r.id);
    },
    visit: async ({ orgId }) => {
      const changed = await refreshRecordPolicies(orgId);
      if (changed.length) console.log(`[record-access] org ${orgId}: policies put on ${changed.length} table${changed.length === 1 ? "" : "s"}`);
      return { changed: changed.length };
    },
  });
}

export const listSubject: PlatformRecordAccess["listSubject"] = async (orgId, id) => {
  const row = await meta.selectFrom("workspace_module_instances").selectAll().where("org_id", "=", orgId).where("id", "=", id).executeTakeFirst();
  if (!row || (await hiddenFromThisRequest(orgId)).has(id)) return null;
  const { getEntry } = await import("../modules/registry.js");
  const manifest = getEntry(row.module_name)?.manifest;
  if (manifest?.instanceability !== "multi") return null;
  const tablePrefix = manifest.schema?.tablePrefix;
  if (!tablePrefix) return null;
  return { id, title: row.display_name, instance: row.instance_name, tablePrefix };
};

export const changed: PlatformRecordAccess["changed"] = async (orgId) => {
  forgetPerRequest((key) => key.startsWith("record-access:") || key.startsWith(`instance:${orgId}:`));
  const { bumpWorkspaceShape } = await import("./workspace-shape.js");
  await bumpWorkspaceShape(orgId);
};

export async function privateListIds(orgId: string): Promise<Set<string>> {
  if (!(await privateListsOn(orgId))) return new Set();
  return asWorkspaceItself(async () => {
    const db = await workspaceDb(orgId);
    const rows = await sql<{ record_id: string }>`select record_id from core_record_access_rules where subject_instance is not null`.execute(db);
    return new Set(rows.rows.map((row) => row.record_id));
  });
}

export function privateListsOn(orgId: string): Promise<boolean> {
  return perRequest(`record-access:lists:${orgId}`, async () => {
    const row = await meta.selectFrom("orgs").select("private_lists_on").where("id", "=", orgId).executeTakeFirst();
    return !!row?.private_lists_on;
  });
}

export async function keepDeletedList(orgId: string, id: string, instance: unknown): Promise<void> {
  if (typeof instance !== "string" || !(await privateListsOn(orgId))) return;
  await asWorkspaceItself(async () => {
    const db = await workspaceDb(orgId);
    await sql`insert into core_record_access_deleted_lists (record_id, list_id)
      select ${id}, record_id from core_record_access_rules where subject_instance = ${instance}
      on conflict (record_id) do nothing`.execute(db);
  });
}

export async function forgetDeletedList(orgId: string, id: string): Promise<void> {
  if (!(await privateListsOn(orgId))) return;
  await asWorkspaceItself(async () => {
    await sql`delete from core_record_access_deleted_lists where record_id = ${id}`.execute(await workspaceDb(orgId));
  });
}

export async function retireListRestriction(orgId: string, id: string, rememberOnly = false): Promise<void> {
  if (!(await privateListsOn(orgId))) return;
  await asWorkspaceItself(async () => {
    const db = await workspaceDb(orgId);
    const rule = (await sql<{ subject_instance: string; subject_table_prefix: string }>`select subject_instance, subject_table_prefix from core_record_access_rules where record_id = ${id} and subject_instance is not null`.execute(db)).rows[0];
    if (!rule) return;
    const tables = (await sql<{ table_name: string }>`select table_name from information_schema.columns
      where table_schema = 'public' and left(table_name, length(${rule.subject_table_prefix})) = ${rule.subject_table_prefix}
      group by table_name having bool_or(column_name = 'instance') and bool_or(column_name = 'id' and udt_name in ('uuid', 'text'))`.execute(db)).rows;
    for (const table of tables) await sql`insert into core_record_access_deleted_lists (record_id, list_id)
      select id::text, ${id} from ${sql.table(table.table_name)} where instance = ${rule.subject_instance}
      on conflict (record_id) do nothing`.execute(db);
    if (rememberOnly) return;
    // Preserve the audience for deleted records even if the list name is reused.
    await sql`update core_record_access_rules set subject_instance = ${`deleted:${id}`} where record_id = ${id} and subject_instance is not null`.execute(db);
  });
}

export async function hiddenCandidates(orgId: string, ids: readonly string[]): Promise<ReadonlySet<string>> {
  return hiddenIds(orgId, await currentReader(orgId), ids);
}

export async function visibleInstances<T extends { instance_name: string }>(orgId: string, rows: T[]): Promise<T[]> {
  const hidden = await hiddenFromThisRequest(orgId);
  // registry-filter-ok: audience privacy excludes a list, rather than selecting kinds by routing shape.
  return rows.filter((row) => !hidden.has(row.instance_name));
}

export async function hiddenForUser(orgId: string, userId: string, ids: readonly string[]): Promise<ReadonlySet<string>> {
  if (!(await recordAccessOn(orgId))) return new Set();
  return hiddenIds(orgId, await readerFor(orgId, userId), ids);
}

export const unreadableFields: PlatformRecordAccess["unreadableFields"] = async (orgId) => {
  const actor = currentActor();
  if (!actor) return new Set<string>();
  const org = orgId ?? currentWorkspace() ?? currentAutomaticOrg();
  if (!org) throw new Error("Open the workspace before preparing this document.");
  const scope = currentRequestScope();
  if (scope?.workspaceId === org && scope.unreadableFields) return scope.unreadableFields;
  const userId = actor.viewing?.orgId === org ? actor.viewing.personId : actor.userId;
  return workspaceFieldRead(`${org}:${userId}`, () => perRequest(`paper-fields:${org}:${userId}`, async () => {
    const member = await meta.selectFrom("org_memberships").select("role").where("org_id", "=", org).where("user_id", "=", userId).executeTakeFirst();
    const { hiddenFieldsFor } = await import("./field-scope-projection.js");
    return hiddenFieldsFor(org, userId, member?.role ?? "guest");
  }));
};
export const assertPaperReadable: PlatformRecordAccess["assertPaperReadable"] = async (data, orgId) => {
  const { assertCompletePaper } = await import("@cobblr/platform-contract/paper-fields");
  assertCompletePaper(data, await unreadableFields(orgId));
};

export const enforcingRead: PlatformRecordAccess["enforcingRead"] = async (orgId, supplied, read) => {
  if (!supplied && !orgId) throw new Error("An enforcement read needs its workspace or connection.");
  const db = (supplied ?? await workspaceDb(orgId!)) as Kysely<unknown>;
  const onConnection = async (connection: Kysely<unknown>) => {
    const saved = await sql<{ reader: string | null }>`select current_setting(${READER_SETTING}, true) as reader`.execute(connection);
    await sql`select set_config(${READER_SETTING}, '', false)`.execute(connection);
    try {
      return await asWorkspaceItself(() => read(connection));
    } finally {
      await sql`select set_config(${READER_SETTING}, ${saved.rows[0]?.reader ?? ""}, false)`.execute(connection);
    }
  };
  return db.isTransaction ? onConnection(db) : db.connection().execute(onConnection);
};
