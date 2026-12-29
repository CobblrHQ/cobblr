import * as activity from "./activity.js";
import { mayCorrectRecord } from "./assistant-correction.js";
import { currentActor } from "../lib/request-context.js";
// Move records between instances of one module.
//
// The row never moves and its uuid never changes: a module flips one column
// (inventory's `instance`) and the record's kind string follows, because the
// kind IS a function of that column. Everything below is about the references
// that stored the old kind beside the id. See instance-move.ts for the list and
// docs/design-decisions/move-between-instances.md for why this is not the
// cross-module migration the substrate doc forbids.

import { sql, type Kysely } from "kysely";
import { isAPersonsOwnAnswer, NEEDS_A_PERSON } from "@cobblr/platform-contract/person-door";
import { forgetPerRequest } from "../lib/request-context.js";
import { privateListIds } from "./record-access.js";
import { platform } from "@cobblr/platform-contract";
import { explain } from "./explain.js";
import { currentChainId, runChain } from "../lib/request-context.js";
import { meta } from "../db/meta.js";
import { getTenantDb } from "../db/tenant.js";
import { existingTables } from "./existing-tables.js";
import { SATELLITE_TABLES, type SatelliteRef } from "./instance-move.js";
import { getInstance } from "./instances.js";

const movers = new Map<string, InstanceMover>();

export interface InstanceMover {
  /** Flip the instance column for these ids. MUST be a plain update: never
   *  insert, never delete, never mint an id. Returns the ids actually moved,
   *  so the platform rewrites references for exactly those and no others. */
  move(orgId: string, ids: string[], from: string, to: string, db: unknown, expectedUpdatedAt?: string): Promise<string[]>;
  versionFor?(orgId: string, id: string): Promise<string | null>;
  /** The kind string this module's records answer to in a given instance.
   *  Only the module knows its own default-instance rule (inventory's default
   *  is `inventory:part`, every named one is `<instance>:item`). */
  kindFor(instance: string): string;
  /** Each record's custom-field bag, for the preview's carry list. */
  metadataFor(orgId: string, ids: string[]): Promise<Array<Record<string, unknown>>>;
  /** Which list each of these records is in NOW. Only the module knows where
   *  its own rows keep that. Optional so an existing mover keeps working; a
   *  caller that needs it says so (see instancesHolding). */
  instancesOf?(orgId: string, ids: string[]): Promise<string[]>;
}

export function registerMover(moduleName: string, mover: InstanceMover): void {
  movers.set(moduleName, mover);
}

export function getMover(moduleName: string): InstanceMover | undefined {
  return movers.get(moduleName);
}

export interface MovePlan {
  moduleName: string;
  from: string;
  to: string;
  fromKind: string;
  toKind: string;
  ids: string[];
  /** Custom-field values that would render unlabeled in the target, because
   *  the target kind has no def for them. Carried unless the caller opts out. */
  fieldsToCarry: Array<{ name: string; display_label: string; type: string; count: number }>;
}

export interface MoveResult {
  moved: string[];
  fieldsCarried: string[];
  satellitesRewritten: number;
}

class MoveError extends Error {
  constructor(
    message: string,
    readonly code: string,
  ) {
    super(message);
  }
}

/** Same module, both instances real, and actually different. A cross-module
 *  target is refused by name rather than coerced: that move is a different and
 *  far more expensive operation, and pretending otherwise is how a fake
 *  migration gets built. */
async function validate(orgId: string, moduleName: string, from: string, to: string) {
  if (from === to) throw new MoveError("Source and target are the same instance.", "same_instance");
  const [a, b] = await Promise.all([getInstance(orgId, from), getInstance(orgId, to)]);
  if (!a) throw new MoveError(`No instance "${from}" in this workspace.`, "unknown_instance");
  if (!b) throw new MoveError(`No instance "${to}" in this workspace.`, "unknown_instance");
  if (a.module_name !== b.module_name) {
    throw new MoveError(
      `"${from}" belongs to ${a.module_name} and "${to}" to ${b.module_name}. ` +
        `Moving a record between MODULES is a different operation and is not supported.`,
      "cross_module",
    );
  }
  if (a.module_name !== moduleName) {
    throw new MoveError(`"${from}" does not belong to ${moduleName}.`, "wrong_module");
  }
  return { source: a, target: b };
}

/** Which of the moved records' custom-field values would lose their label.
 *  Values live in the row's `metadata` and travel for free; a def keyed to the
 *  old kind does not, so without this they render unlabeled and it reads as
 *  data loss even though nothing was lost. */
async function fieldCarryPlan(
  orgId: string,
  fromKind: string,
  toKind: string,
  metadatas: Array<Record<string, unknown>>,
): Promise<MovePlan["fieldsToCarry"]> {
  const [sourceDefs, targetDefs] = await Promise.all([
    meta
      .selectFrom("module_field_defs")
      .select(["name", "display_label", "type"])
      .where("org_id", "=", orgId)
      .where("entity_kind", "=", fromKind)
      .execute(),
    meta
      .selectFrom("module_field_defs")
      .select(["name"])
      .where("org_id", "=", orgId)
      .where("entity_kind", "=", toKind)
      .execute(),
  ]);
  const already = new Set(targetDefs.map((d) => d.name));
  const plan: MovePlan["fieldsToCarry"] = [];
  for (const def of sourceDefs) {
    if (already.has(def.name)) continue;
    // Only fields the moved records ACTUALLY use. Carrying every def would
    // reshape the destination for the whole workspace on the strength of one
    // record's move.
    const count = metadatas.filter(
      (m) => m[def.name] !== undefined && m[def.name] !== null && m[def.name] !== "",
    ).length;
    if (count > 0) plan.push({ ...def, count });
  }
  return plan;
}

/** Rewrite one reference table. Scoped by the record ids (which never change)
 *  AND filtered on the OLD kind, which makes a re-run after a crash between the
 *  two transactions a no-op rather than a double-apply, and stops it touching a
 *  row that merely shares a uuid. Table and column names come from the frozen
 *  descriptor list, never from user input. */
async function rewrite(
  db: Kysely<never>,
  ref: SatelliteRef,
  fromKind: string,
  toKind: string,
  ids: string[],
  orgId: string,
): Promise<number> {
  if (fromKind === toKind || ids.length === 0) return 0;
  if (ref.stableKind) return 0;
  const [fromModule, fromType] = fromKind.split(":");
  const [toModule, toType] = toKind.split(":");
  const t = sql.table(ref.table);
  const idCol = sql.ref(ref.idCol);
  const kindCol = sql.ref(ref.kindCol);
  // The id columns are a mix of uuid and text across these tables, so compare
  // as text and let Postgres cast once rather than guessing per table.
  const idList = sql.join(ids.map((i) => sql`${i}`));

  const scope = ref.db === "meta" ? sql`and org_id = ${orgId}` : sql``;
  if (ref.table === "tidy_suppressions") {
    await sql`
      insert into tidy_suppressions (org_id, kind, record_kind, record_id, until_at)
      select org_id, kind, ${toKind}, record_id, until_at from tidy_suppressions
      where org_id = ${orgId} and record_kind = ${fromKind} and record_id in (${idList})
      on conflict (org_id, kind, record_kind, record_id) do update
      set until_at = case when tidy_suppressions.until_at is null or excluded.until_at is null
        then null else greatest(tidy_suppressions.until_at, excluded.until_at) end
    `.execute(db);
    const removed = await sql`delete from tidy_suppressions
      where org_id = ${orgId} and record_kind = ${fromKind} and record_id in (${idList})`.execute(db);
    return Number(removed.numAffectedRows ?? 0);
  }
  const res = ref.splitKind
    ? await sql`
        update ${t}
           set ${kindCol} = ${toType}, ${sql.ref(ref.moduleCol!)} = ${toModule}
         where ${idCol}::text in (${idList}) ${scope}
           and ${kindCol} = ${fromType}
           and ${sql.ref(ref.moduleCol!)} = ${fromModule}
      `.execute(db)
    : ref.moduleCol
      ? await sql`
          update ${t}
             set ${kindCol} = ${toType}, ${sql.ref(ref.moduleCol)} = ${toModule}
           where ${idCol}::text in (${idList}) ${scope}
             and ${kindCol} = ${fromType}
        `.execute(db)
      : await sql`
          update ${t}
             set ${kindCol} = ${toKind}
           where ${idCol}::text in (${idList}) ${scope}
             and ${kindCol} = ${fromKind}
        `.execute(db);
  return Number(res.numAffectedRows ?? 0);
}

/** Build the preview: what would move, and what the user is agreeing to. */
export async function planMove(
  orgId: string,
  moduleName: string,
  ids: string[],
  from: string,
  to: string,
  metadatas: Array<Record<string, unknown>>,
): Promise<MovePlan> {
  await validate(orgId, moduleName, from, to);
  const mover = movers.get(moduleName);
  if (!mover) throw new MoveError(`${moduleName} does not support moving records.`, "no_mover");
  const fromKind = mover.kindFor(from);
  const toKind = mover.kindFor(to);
  return {
    moduleName,
    from,
    to,
    fromKind,
    toKind,
    ids,
    fieldsToCarry: await fieldCarryPlan(orgId, fromKind, toKind, metadatas),
  };
}

/**
 * Run the move. TWO transactions, not one: the references span two databases
 * (tags and files are tenant-side, QR tokens and activity are in cobblr_meta)
 * and this platform has no distributed transaction. So:
 *
 *   1. tenant tx: the module's column flip + every tenant-side rewrite, atomic.
 *      A failure here rolls back to "nothing happened".
 *   2. meta tx: the meta-side rewrites + the field defs.
 *
 * A crash between them leaves records in the new instance with meta references
 * still on the old kind. Every rewrite filters on the old kind, so re-issuing
 * the same move completes it instead of erroring or double-applying. That is
 * the case the crash-window test exercises. Nobody re-issued it, though: the
 * records looked moved while their labels found nothing and their custom
 * fields were hidden (#9071). So the move is written down first
 * (record_move_intents), removed in the meta commit, and one left behind is
 * finished by the move recovery pass (registerMoveRecovery).
 */
export async function moveRecords(
  orgId: string,
  moduleName: string,
  ids: string[],
  from: string,
  to: string,
  opts: { carryFields?: string[]; intentId?: string } = {},
): Promise<MoveResult> {
  const { source } = await validate(orgId, moduleName, from, to);
  if (source && !opts.intentId && (await privateListIds(orgId)).has(source.id) && !(await isAPersonsOwnAnswer({}))) {
    throw new MoveError(NEEDS_A_PERSON, "needs_a_person");
  }
  forgetPerRequest((key) => key.startsWith("record-access:hidden:"));
  const mover = movers.get(moduleName);
  if (!mover) throw new MoveError(`${moduleName} does not support moving records.`, "no_mover");
  if (ids.length === 0) return { moved: [], fieldsCarried: [], satellitesRewritten: 0 };
  const intentId =
    opts.intentId ??
    (await meta
      .insertInto("record_move_intents")
      .values({ org_id: orgId, module_name: moduleName, ids, from_instance: from, to_instance: to, carry_fields: opts.carryFields ?? [], chain_id: currentChainId() })
      .returning("id")
      .executeTakeFirstOrThrow()).id;
  const forgetIntent = () => meta.deleteFrom("record_move_intents").where("id", "=", intentId).execute();

  const fromKind = mover.kindFor(from);
  const toKind = mover.kindFor(to);
  const actor = currentActor();
  let expectedUpdatedAt: string | undefined;
  const checkCorrection = async () => {
    if (!actor?.assistant) return;
    const version = ids.length === 1 ? await mover.versionFor?.(orgId, ids[0]!) : null;
    if (!version) throw new MoveError("This kind of record cannot be corrected by an assistant.", "needs_a_person");
    expectedUpdatedAt = version;
    if (!(await mayCorrectRecord(orgId, actor.userId, actor.apiTokenId, fromKind, ids))) throw new MoveError("Only a record this connection made in the last 24 hours and nobody else touched can be moved by the assistant. A person moves other records.", "needs_a_person");
    const plan = await planMove(orgId, moduleName, ids, from, to, await mover.metadataFor(orgId, ids));
    const missing = plan.fieldsToCarry.filter(f => !opts.carryFields?.includes(f.name));
    if (missing.length) throw new MoveError(`The new list has no home for: ${missing.map(f => f.display_label).join(", ")}. Read the preview and pass carry_fields with their names to keep them.`, "fields_need_a_home");
  };
  await checkCorrection().catch(async err => { await forgetIntent(); throw err; });
  const tenantDb = await getTenantDb(orgId);

  let moved: string[] = [];
  let rewritten = 0;

  // ── 1. tenant ────────────────────────────────────────────────────────────
  // A failure here is answered to the person as a move that did not happen,
  // so its intent goes too: recovery never makes a move they were told failed.
  await tenantDb.transaction().execute(async (trx) => {
    // The module writes through OUR transaction handle, not its own pool
    // connection, or its update would sit outside this transaction.
    moved = await mover.move(orgId, ids, from, to, trx, expectedUpdatedAt);
    if (expectedUpdatedAt && moved.length !== ids.length) throw new MoveError("This record changed while it was being moved. A person moves it now.", "needs_a_person");
    if (moved.length === 0) return;
    const t = trx as unknown as Kysely<never>;
    const tenantRefs = SATELLITE_TABLES.filter((r) => r.db === "tenant");
    const present = await existingTables(t, [...new Set(tenantRefs.map((r) => r.table))]);
    for (const ref of tenantRefs) {
      if (!present.has(ref.table)) continue; // module not enabled here
      rewritten += await rewrite(t, ref, fromKind, toKind, moved, orgId);
    }
  }).catch(async (err) => {
    await forgetIntent().catch(() => {});
    throw err;
  });

  if (moved.length === 0) {
    await forgetIntent();
    return { moved: [], fieldsCarried: [], satellitesRewritten: 0 };
  }
  moveDiesHereForTests(orgId);

  // ── 2. meta ──────────────────────────────────────────────────────────────
  const carried: string[] = [];
  await meta.transaction().execute(async (trx) => {
    const m = trx as unknown as Kysely<never>;
    const metaRefs = SATELLITE_TABLES.filter((r) => r.db === "meta");
    const presentMeta = await existingTables(m, [...new Set(metaRefs.map((r) => r.table))]);
    for (const ref of metaRefs) {
      if (!presentMeta.has(ref.table)) continue;
      rewritten += await rewrite(m, ref, fromKind, toKind, moved, orgId);
    }
    if (opts.carryFields?.length) {
      const defs = await trx
        .selectFrom("module_field_defs")
        .selectAll()
        .where("org_id", "=", orgId)
        .where("entity_kind", "=", fromKind)
        .where("name", "in", opts.carryFields)
        .execute();
      for (const d of defs) {
        // onConflict: a concurrent move of a sibling record may have created
        // the same def a moment ago. Both callers wanted it; one wins quietly.
        await trx
          .insertInto("module_field_defs")
          .values({
            org_id: orgId,
            entity_kind: toKind,
            name: d.name,
            display_label: d.display_label,
            type: d.type,
            required: false,
            position: d.position,
            aggregate: d.aggregate,
            bundle_id: null,
          })
          .onConflict((c) => c.columns(["org_id", "entity_kind", "name"]).doNothing())
          .execute();
        carried.push(d.name);
      }
    }
    await trx.deleteFrom("record_move_intents").where("id", "=", intentId).execute();
  });

  for (const id of moved) {
    const [module, entityType] = toKind.split(":");
    await activity.log({ orgId, action: "moved", ref: { module: module!, entityType: entityType!, entityId: id }, diff: { from, to } });
  }
  const [module, entityType] = (await platform().entities.baseKindOf(orgId, toKind).catch(() => toKind)).split(":") as [string, string];
  for (const entityId of moved) await explain({ orgId, ref: { module, entityType, entityId }, said: "The record’s move between collections was completed.", because: { rule: "A saved move keeps the record’s identity and rewrites its links to its new collection.", saw: { before: { instance: from }, after: { instance: to } }, subject: `collection-move:${intentId}`, about: ["instance"] } });
  return { moved, fieldsCarried: carried, satellitesRewritten: rewritten };
}

/** How old a move's intent is before recovery takes it for one that died. */
export const MOVE_STALE_MS = 5 * 60_000;

/** Test-only: the next moves in one workspace die between their two commits
 *  (#9071). Kept per workspace, so another file's move never takes it. */
const moveFailures = new Map<string, number>();
export function failMoveBetweenCommitsForTests(orgId: string, times: number): void {
  if (times > 0) moveFailures.set(orgId, times);
  else moveFailures.delete(orgId);
}
function moveDiesHereForTests(orgId: string): void {
  const left = moveFailures.get(orgId) ?? 0;
  if (left <= 0) return;
  if (left === 1) moveFailures.delete(orgId);
  else moveFailures.set(orgId, left - 1);
  throw new Error("the move stopped between its two commits (a test's injected failure)");
}

/** Finish, or drop, the moves in a workspace that stopped between their two
 *  commits. Finished only when the records are in their new collection (the
 *  workspace's commit landed); otherwise nothing moved and the intent goes. */
export async function recoverMoves(orgId: string, now = new Date()): Promise<{ finished: number; dropped: number }> {
  const stale = await meta
    .selectFrom("record_move_intents")
    .selectAll()
    .where("org_id", "=", orgId)
    .where("created_at", "<", new Date(now.getTime() - MOVE_STALE_MS))
    .orderBy("created_at")
    .limit(20)
    .execute();
  let finished = 0;
  let dropped = 0;
  for (const intent of stale) {
    const at = await instancesHolding(orgId, intent.module_name, intent.ids).catch(() => null);
    if (at && "instance" in at && at.instance === intent.to_instance) {
      await runChain(() => moveRecords(orgId, intent.module_name, intent.ids, intent.from_instance, intent.to_instance, { carryFields: intent.carry_fields, intentId: intent.id }), intent.chain_id ?? undefined);
      finished++;
    } else {
      await meta.deleteFrom("record_move_intents").where("id", "=", intent.id).execute();
      dropped++;
    }
  }
  return { finished, dropped };
}

export function registerMoveRecovery(): void {
  // SAYS-WHY: moveRecords records the completed move through explain; expired unfinished intents change no record.
  platform().sweeps.register({
    name: "platform.move-recovery",
    everyMs: 10 * 60_000,
    // Only a workspace with a move that stopped part way: no other is opened.
    candidates: async (orgIds) => {
      const rows = await meta
        .selectFrom("record_move_intents")
        .select("org_id")
        .distinct()
        .where("org_id", "in", orgIds)
        .where("created_at", "<", new Date(Date.now() - MOVE_STALE_MS))
        .execute();
      return rows.map((r) => r.org_id);
    },
    visit: async ({ orgId, now }) => recoverMoves(orgId, now),
  });
}

export { MoveError };

/**
 * The one list these records are in, or why that question has no answer.
 *
 * Exists so "put these in Tea" needs only the destination: a person saying it
 * has said everything that matters, and the records themselves know where they
 * are. Asking them to name the list they are looking at is asking them to do
 * the computer's arithmetic.
 *
 * Records spanning two lists is refused rather than guessed: a move is
 * from-one-to-one, and picking a majority would quietly leave some behind.
 */
export async function instancesHolding(
  orgId: string,
  moduleName: string,
  ids: string[],
): Promise<{ instance: string } | { error: string }> {
  const mover = movers.get(moduleName);
  if (!mover?.instancesOf) {
    return { error: `${moduleName} cannot say which list those are in - pass "from".` };
  }
  const found = [...new Set(await mover.instancesOf(orgId, ids))];
  if (found.length === 0) return { error: "none of those records exist" };
  if (found.length > 1) {
    return { error: `those records are in more than one list (${found.join(", ")}) - move one list at a time` };
  }
  return { instance: found[0]! };
}

/** Repair only the omitted meta references; never move a record during a heal. */
export async function healMovedRecordReferences(orgId: string, fromKind: string, toKind: string, id: string): Promise<number> {
  let changed = 0;
  await meta.transaction().execute(async (trx) => {
    for (const ref of SATELLITE_TABLES.filter((r) => r.kindCol === "record_kind" && r.db === "meta")) {
      changed += await rewrite(trx as unknown as Kysely<never>, ref, fromKind, toKind, [id], orgId);
    }
  });
  return changed;
}
