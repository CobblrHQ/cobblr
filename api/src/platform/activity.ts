// ActivityLog primitive. Every CRUD that matters routes through
// here; modules will call `activity.log(...)` from their handlers.
// Append-only — no updates, no deletes by hand.
//
// Retention (audit F8, DATA-21): the table grows forever by default — fine for
// a personal box, a liability on a public host. Setting
// ACTIVITY_LOG_RETENTION_DAYS prunes rows past the window in the daily
// retention sweep (retention.ts: batches, an index on occurred_at, one api
// process at a time). A write never prunes: the old one-in-a-hundred delete
// read the whole table, several at once on a busy server. Unset (default) =
// keep everything.

import { noteHistoryWrite } from "./history-observations.js";
import { reasonForChange } from "./explain.js";
import { keepActivityReferenceTitles } from "./activity-references.js";
import { currentHistoryWrite, historyDiff, noteCreatedLog } from "./record-history.js";
import { diesHereForTests, insertLine, keepLine, metaRefusedForTests, type ActivityLine } from "./activity-trace.js";
import type { Because } from "@cobblr/platform-contract/story";
import { changesOf } from "@cobblr/platform-contract/activity-changes";
import { secretHistoryDiff } from "@cobblr/platform-contract/secret-field";
import { sql, type Kysely, type RawBuilder } from "kysely";
import type { MetaDB } from "../db/schema.js";
import { meta } from "../db/meta.js";
import { actingUserId, currentActor, currentVia, runOutsideRequestScope, type Via, perRequest, currentChainId } from "../lib/request-context.js";
import { currentReader, hiddenCandidates, hiddenForUser } from "./record-access.js";
import type { AuthMethod } from "../db/schema.js";

export interface ActivityRef {
  /** Module name, or `null` for platform-level events. */
  module: string | null;
  /** What kind of thing (e.g. "part", "org", "user"). */
  entityType: string;
  /** The ID inside that module's DB — text so any PK type fits. */
  entityId: string;
}

export interface LogParams {
  orgId: string;
  /** Falsy values (null / undefined) → the helper falls back to the
   *  current-request actor in ALS. Pass `null` explicitly to force a
   *  system entry. */
  userId?: string | null;
  action: string;
  ref: ActivityRef;
  diff?: unknown;
  /** The record as it was: with a patch `diff`, the fields that really
   *  changed are stored beside it as `changes` (old → new, custom fields
   *  included; platform-contract activity-changes). */
  before?: unknown;
  /** Override the auth method. Default: pull from request context if
   *  one is set, else 'system'. */
  authMethod?: AuthMethod;
  /** Override the API token id. Default: pull from request context. */
  apiTokenId?: string | null;
  /** How the write was made (MCP, assistant, automation). Default: the
   *  current async chain's via (runVia), else none. Pass null to force none. */
  via?: Via | null;
  /** Why an automatic act happened (explain.ts). */
  because?: Because;
}

export { historyRefKey, watchingHistoryWrites, noteHistoryWrite } from "./history-observations.js";

type WriteObserver = (orgId: string, ref: ActivityRef) => void;
const writeObservers: WriteObserver[] = [];
/** Told of every row written, after it is: something in that workspace
 *  changed. A module's own route logs its edit here even when it emits no
 *  event, so this is the one place a hand edit is always seen. Must be cheap
 *  for a workspace it does not care about. */
export function observeActivity(fn: WriteObserver): void {
  writeObservers.push(fn);
}

/** The line `p` writes, with who made it, how, and what changed, read from
 *  the request it is made in: the same for a line written now and one kept
 *  in the workspace beside its change (activity-trace.ts). */
export async function lineOf(p: LogParams, opts: { ownDiffOnly?: boolean } = {}): Promise<{ line: ActivityLine; write: ReturnType<typeof currentHistoryWrite> }> {
  // Auto-resolve actor from the current request's AsyncLocalStorage
  // context when caller didn't override.
  const actor = currentActor();
  const userId = p.userId !== undefined ? p.userId : actingUserId();
  const authMethod: AuthMethod =
    p.authMethod ?? (actor ? actor.authMethod : "system");
  const apiTokenId =
    p.apiTokenId !== undefined ? p.apiTokenId : (actor?.apiTokenId ?? null);
  const via = p.via !== undefined ? p.via : currentVia();
  // ownDiffOnly: the line is kept inside the record's own transaction, which
  // holds one of the workspace pool's few connections. Nothing is read: not
  // the record's after-state (it has not committed), and not the titles of
  // the records the change refers to, which would ask the same pool for a
  // second connection while this one is held; two such transactions at once
  // ran the pool dry (#9041's rig run). The line sent after the commit has both.
  const write = !opts.ownDiffOnly && (p.action === "updated" || p.action.endsWith("_updated"))
    ? currentHistoryWrite(p.orgId, `${p.ref.module}:${p.ref.entityType}`, p.ref.entityId)
    : null;
  const after = write ? await write.readAfter() : null;
  const rawDiff = write && after ? historyDiff(write.before, after) :
    p.before !== undefined && p.diff && typeof p.diff === "object" && !Array.isArray(p.diff)
      ? { ...(p.diff as Record<string, unknown>), changes: changesOf(p.before, p.diff), ...((p.before as { id?: unknown })?.id === p.ref.entityId ? { version_before: p.before } : {}) }
      : p.diff;

  const diff = opts.ownDiffOnly ? secretHistoryDiff(rawDiff) : await keepActivityReferenceTitles(p.orgId, [`${p.ref.module}:${p.ref.entityType}`], secretHistoryDiff(rawDiff));

  const because = reasonForChange({ ...p, before: write?.before ?? p.before, diff: rawDiff });
  const line: ActivityLine = {
    org_id: p.orgId,
    user_id: userId,
    module_name: p.ref.module,
    action: p.action,
    entity_type: p.ref.entityType,
    entity_id: p.ref.entityId,
    diff: diff === undefined ? null : secretHistoryDiff(diff),
    auth_method: authMethod,
    api_token_id: apiTokenId,
    via_kind: via?.kind ?? null,
    via_label: via?.label ?? null,
    trace_id: write && !write.logged ? write.traceId ?? null : null,
    occurred_at: null,
    ...chained(),
    ...(because ? { because: secretHistoryDiff(because) } : {}),
  };
  return { line, write };
}

function chained(): { chain_id?: string } {
  const id = currentChainId();
  return id ? { chain_id: id } : {};
}

/** What follows a line landing: its write is logged, a create is noted, and
 *  whoever watches the workspace's writes is told. */
export function afterLogged(p: Pick<LogParams, "orgId" | "action" | "ref">, write: ReturnType<typeof currentHistoryWrite>): void {
  noteHistoryWrite(p.ref);
  if (write) write.logged = true;
  if (p.action.endsWith("_created")) noteCreatedLog(p.ref.module, p.ref.entityType, p.ref.entityId);
  for (const fn of writeObservers) {
    try {
      runOutsideRequestScope(() => fn(p.orgId, p.ref));
    } catch (err) {
      console.error("[activity] observer failed:", err);
    }
  }
}

export async function log(p: LogParams, db: Kysely<MetaDB> = meta): Promise<void> {
  const { line, write } = await lineOf(p);
  if (line.trace_id && diesHereForTests(p.orgId, { action: p.action, entityId: p.ref.entityId })) throw new Error("the api died between the change and its History line (test)");
  if (db === meta) {
    // The change this records has already been made in the workspace: a
    // line the server's database refuses is kept there, never lost.
    try {
      if (metaRefusedForTests(p.orgId)) throw new Error("the server's database refused the History line (test)");
      await insertLine(line);
    } catch (err) {
      if (!(await keepLine(line, err))) throw err;
    }
  } else {
    await insertLine(line, db);
  }
  afterLogged(p, write);
}

/** The name each record of a kind was created with, for the ones whose
 *  creation name matches `pattern` (case-insensitive, run by the database),
 *  from the creation entry of its log. The first entry wins (a record is
 *  created once). */
export async function createdNamesMatching(
  orgId: string,
  p: { module: string; entityType: string; pattern: string; limit?: number },
): Promise<Array<{ entityId: string; name: string }>> {
  const rows = await meta
    .selectFrom("activity_log")
    .select(["entity_id", sql<string>`diff->>'name'`.as("name")])
    .where("org_id", "=", orgId)
    .where("module_name", "=", p.module)
    .where("entity_type", "=", p.entityType)
    .where("action", "=", `${p.entityType}_created`)
    .where(sql<boolean>`diff->>'name' ~* ${p.pattern}`)
    .orderBy("occurred_at", "asc")
    .limit(p.limit ?? 5000)
    .execute();
  const seen = new Set<string>();
  const out: Array<{ entityId: string; name: string }> = [];
  for (const r of rows) {
    if (seen.has(r.entity_id)) continue;
    seen.add(r.entity_id);
    out.push({ entityId: r.entity_id, name: r.name });
  }
  return out;
}

/** The fields a person emptied, by record: a value was there and the edit left
 *  none. `changes` holds each edit's old and new value (activity-changes.ts). */
export async function fieldsPeopleEmptied(orgId: string, p: { module: string; entityType: string; ids: readonly string[] }): Promise<Map<string, Set<string>>> {
  const out = new Map<string, Set<string>>();
  const ids = [...new Set(p.ids)];
  const CHUNK = 1000;
  for (let i = 0; i < ids.length; i += CHUNK) {
    const rows = await meta
      .selectFrom("activity_log")
      .select(["entity_id", sql<unknown>`diff->'changes'`.as("changes")])
      .where("org_id", "=", orgId)
      .where("module_name", "=", p.module)
      .where("entity_type", "=", p.entityType)
      .where("entity_id", "in", ids.slice(i, i + CHUNK))
      .where("user_id", "is not", null)
      .where("auth_method", "!=", "system")
      .where("action", "<>", "explained")
      .where(sql<boolean>`jsonb_path_exists(diff, '$.changes[*] ? (@.to == null || @.to == "")')`)
      .execute();
    for (const r of rows) {
      for (const c of Array.isArray(r.changes) ? (r.changes as Array<{ field?: unknown; from?: unknown; to?: unknown }>) : []) {
        const none = (v: unknown) => v === null || v === undefined || v === "";
        if (typeof c.field !== "string" || !none(c.to) || none(c.from)) continue;
        out.set(r.entity_id, (out.get(r.entity_id) ?? new Set()).add(c.field));
      }
    }
  }
  return out;
}

/** The newest change anyone recorded on these records, or null for none. */
export async function newestChangeOn(orgId: string, ids: readonly string[]): Promise<number | null> {
  if (!ids.length) return null;
  const row = await meta
    .selectFrom("activity_log")
    .select((eb) => eb.fn.max("id").as("id"))
    .where("org_id", "=", orgId)
    .where("entity_id", "in", [...ids])
    .where("action", "<>", "explained")
    .executeTakeFirst();
  return row?.id == null ? null : Number(row.id);
}

/** The newest entry of this action on one record: where a run that logs its
 *  own line once it is done (a recount applied) ends. */
export async function entryOf(orgId: string, p: { entityId: string; action: string }): Promise<number | null> {
  const row = await meta
    .selectFrom("activity_log")
    .select((eb) => eb.fn.max("id").as("id"))
    .where("org_id", "=", orgId)
    .where("entity_id", "=", p.entityId)
    .where("action", "=", p.action)
    .executeTakeFirst();
  return row?.id == null ? null : Number(row.id);
}

/** What someone else changed on these records after entry `after`, as the
 *  sentence an Undo refuses with, or null when nobody did. A change the
 *  platform made on its own (a wire, a sweep) is not someone's change, and
 *  the person's own later change is theirs to stack (#7924). */
export async function changeSince(orgId: string, p: { ids: readonly string[]; after: number; userId: string | null }): Promise<string | null> {
  if (!p.ids.length) return null;
  const userId = p.userId;
  const later = await meta
    .selectFrom("activity_log as a")
    .leftJoin("users as u", "u.id", "a.user_id")
    .select(["a.user_id", "a.action", "u.display_name"])
    .where("a.org_id", "=", orgId)
    .where("a.entity_id", "in", [...p.ids])
    .where("a.id", ">", p.after)
    .where("a.auth_method", "!=", "system")
    // A reason written beside a change is not a change.
    .where("a.action", "<>", "explained")
    .where((eb) => (userId ? eb.or([eb("a.user_id", "is", null), eb("a.user_id", "!=", userId)]) : eb.val(true)))
    .orderBy("a.id", "desc")
    .limit(1)
    .executeTakeFirst();
  if (!later) return null;
  const who = later.display_name ?? "someone else";
  return `This changed after it was done (${who} ${saidAs(later.action)} it since), so Undo would take that away too. Nothing was undone; look at it and change it back yourself if you still need to.`;
}

function saidAs(action: string): string {
  const verb = action.replace(/^.*?_?(created|updated|deleted|lent|returned|restored|moved|adjusted|archived)$/, "$1");
  return verb === action ? "changed" : verb;
}

/** One row of a bulk write (an import of thousands): `diff.import_row` marks
 *  it, so a record's own History carries it while the workspace's and the
 *  person's feeds leave it to the bulk write's one summary line (#5963). */
export const IMPORT_ROW = "import_row";

/** Many entries from one bulk write, by one person, in one INSERT per chunk:
 *  every record a 40k-row import makes gets its own History line without 40k
 *  round trips. Each entry's diff is marked IMPORT_ROW. */
export async function logMany(p: { orgId: string; userId?: string | null; rows: ReadonlyArray<{ action: string; ref: ActivityRef; diff?: Record<string, unknown> }> }): Promise<void> {
  if (!p.rows.length) return;
  const actor = currentActor();
  const userId = p.userId !== undefined ? p.userId : actingUserId();
  const authMethod: AuthMethod = actor ? actor.authMethod : "system";
  const apiTokenId = actor?.apiTokenId ?? null;
  const via = currentVia();
  const CHUNK = 500;
  const lines: ActivityLine[] = [];
  for (const r of p.rows) {
    const line: ActivityLine = {
      org_id: p.orgId,
      user_id: userId,
      module_name: r.ref.module,
      action: r.action,
      entity_type: r.ref.entityType,
      entity_id: r.ref.entityId,
      diff: secretHistoryDiff({ ...(r.diff ?? {}), [IMPORT_ROW]: true }),
      auth_method: authMethod,
      api_token_id: apiTokenId,
      via_kind: via?.kind ?? null,
      via_label: via?.label ?? null,
      trace_id: null,
      occurred_at: null,
      ...chained(),
      ...(reasonForChange(r) ? { because: secretHistoryDiff(reasonForChange(r)) } : {}),
    };
    lines.push(line);
  }
  for (let i = 0; i < lines.length; i += CHUNK) {
    const chunk = lines.slice(i, i + CHUNK);
    try {
      if (metaRefusedForTests(p.orgId)) throw new Error("the server's database refused the History lines (test)");
      await meta
        .insertInto("activity_log")
        .values(chunk.map(({ trace_id: _t, occurred_at: _o, ...l }) => ({ ...l, diff: l.diff as object, auth_method: l.auth_method as AuthMethod })))
        .execute();
    } catch (err) {
      for (const l of chunk) if (!(await keepLine(l, err))) throw err;
    }
  }
  for (const r of p.rows) {
    noteHistoryWrite(r.ref);
    if (r.action.endsWith("_created")) noteCreatedLog(r.ref.module, r.ref.entityType, r.ref.entityId);
    for (const fn of writeObservers) {
      try {
        runOutsideRequestScope(() => fn(p.orgId, r.ref));
      } catch (err) {
        console.error("[activity] observer failed:", err);
      }
    }
  }
}

/** Actions that record what the OPERATOR did to a workspace, kept for the
 *  operator's own audit and never shown to the workspace's members. The owner
 *  decided (2026-09-08) that a member should not see "support looked here" in
 *  their feed; the record still exists, on the operator side only. Anything
 *  listed here is filtered out of every member-facing list BY DEFAULT, so a
 *  new tenant-facing route cannot leak it by forgetting a flag. */
export const OPERATOR_ONLY_ACTIONS: ReadonlySet<string> = new Set(["impersonation_started", "workspace_plan_changed"]);

export function isOperatorOnlyAction(action: string): boolean {
  return OPERATOR_ONLY_ACTIONS.has(action) || action.startsWith("impersonation_");
}

export interface ListParams {
  orgId: string;
  /** Rows from this id on. A sandbox's feed starts at its hand-over: the seed
   *  before it was the platform's, logged as the guest, and read as "You
   *  updated 4 items · 5h ago" to a visitor who had just arrived (#9485). */
  fromId?: number;
  /** Operator surfaces only. Member-facing lists leave this unset and never see
   *  OPERATOR_ONLY_ACTIONS. */
  includeOperatorOnly?: boolean;
  limit?: number;
  cursorBeforeId?: number;
  /** Restrict to actions matching this list. */
  actions?: string[];
  /** Also the lines that say why something happened, or did not. */
  reasons?: boolean;
  /** Filter by auth method. */
  authMethods?: AuthMethod[];
  /** Filter by a specific API token id. */
  apiTokenId?: string;
  /** Filter by entity type. */
  entityType?: string;
  /** Only what one module wrote (an app's feed of one module). */
  moduleName?: string;
  /** One thing by its id: one logged with no module of its own, like a
   *  wire's firings (entity_type "binding", its id), #6129. Never ignored. */
  entityId?: string;
  /** One record's history: the module, type and id it was logged under (the
   *  shape of activity_log_entity_idx). */
  entity?: { module: string; type: string; id: string };
}

export interface ActivityEntry {
  id: number;
  user_id: string | null;
  module_name: string | null;
  action: string;
  entity_type: string;
  entity_id: string;
  diff: unknown | null;
  auth_method: AuthMethod;
  api_token_id: string | null;
  via_kind: string | null;
  via_label: string | null;
  occurred_at: Date;
  because: unknown;
  chain_id: string | null;
}

/** The log rows these filters select, before any window. One definition, so
 *  a page and its count can never select different rows. */
function selected(p: ListParams) {
  let q = meta.selectFrom("activity_log").where("org_id", "=", p.orgId);
  if (typeof p.fromId === "number") q = q.where("id", ">=", p.fromId);
  if (!p.includeOperatorOnly) {
    q = q.where("action", "not in", [...OPERATOR_ONLY_ACTIONS]).where("action", "not like", "impersonation\\_%");
  }
  if (p.actions && p.actions.length > 0) q = q.where("action", "in", p.actions);
  if (p.authMethods && p.authMethods.length > 0) q = q.where("auth_method", "in", p.authMethods);
  if (p.apiTokenId) q = q.where("api_token_id", "=", p.apiTokenId);
  if (p.moduleName) q = q.where("module_name", "=", p.moduleName);
  if (p.entityType) q = q.where("entity_type", "=", p.entityType);
  if (p.entityId) q = q.where("entity_id", "=", p.entityId);
  if (p.entity) {
    q = q.where("module_name", "=", p.entity.module).where("entity_type", "=", p.entity.type).where("entity_id", "=", p.entity.id);
  } else {
    // A feed reads a bulk write as its one summary line, never its rows.
    q = q.where(sql<boolean>`coalesce(diff->>${IMPORT_ROW}, '') <> 'true'`);
  }
  // A list is what changed. Why, or why nothing did, comes only when asked for:
  // a reader who takes the first line for the newest change is never handed a reason.
  if (!p.reasons && !p.actions?.includes("explained")) q = q.where("action", "<>", "explained");
  return q;
}

export async function activityAudience(
  refs: readonly { org_id: string; entity_id: string }[],
  options: { userId?: string; orgColumn?: string; recordColumn?: string } = {},
): Promise<{ condition: RawBuilder<boolean> }> {
  const groups = new Map<string, string[]>();
  for (const ref of refs) {
    const ids = groups.get(ref.org_id) ?? [];
    ids.push(ref.entity_id);
    groups.set(ref.org_id, ids);
  }
  const conditions: RawBuilder<boolean>[] = [];
  for (const [orgId, ids] of groups) {
    const denied = options.userId ? await hiddenForUser(orgId, options.userId, ids) : await hiddenCandidates(orgId, ids);
    if (denied.size) conditions.push(sql<boolean>`(${sql.ref(options.orgColumn ?? "org_id")} <> ${orgId}
      or ${sql.ref(options.recordColumn ?? "entity_id")} <> all(${[...denied]}::text[]))`);
  }
  return { condition: conditions.length ? sql<boolean>`(${sql.join(conditions, sql` and `)})` : sql<boolean>`true` };
}

async function selectedForReader(p: ListParams) {
  const q = selected(p);
  if (await currentReader(p.orgId) === null) return { query: q };
  const { limit: _limit, cursorBeforeId: _cursor, ...filters } = p;
  const audience = await perRequest(`activity:audience:${JSON.stringify(filters)}`, async () => {
    const refs = await selected(p).select("entity_id").distinct().execute();
    return activityAudience(refs.map((row) => ({ ...row, org_id: p.orgId })));
  });
  return { query: q.where(audience.condition) };
}

// history-raw: the seam's own read; the one door that hands its lines to a person (routes/orgs.ts) takes them through readableHistory.
export async function list(p: ListParams): Promise<ActivityEntry[]> {
  const limit = Math.min(Math.max(p.limit ?? 25, 1), 100);
  let q = (await selectedForReader(p)).query
    .select([
      "id",
      "user_id",
      "module_name",
      "action",
      "entity_type",
      "entity_id",
      "diff",
      "auth_method",
      "api_token_id",
      "via_kind",
      "via_label",
      "occurred_at",
      "because",
      "chain_id",
    ])
    .orderBy("id", "desc")
    .limit(limit);
  if (typeof p.cursorBeforeId === "number") q = q.where("id", "<", p.cursorBeforeId);
  return q.execute();
}

/** How many entries the same filters select in all, whatever page is shown. */
export async function count(p: ListParams): Promise<number> {
  const r = await (await selectedForReader(p)).query.select(({ fn }) => fn.countAll<number>().as("n")).executeTakeFirst();
  return Number(r?.n ?? 0);
}
