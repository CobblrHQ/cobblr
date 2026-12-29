// The AI change ledger — the standing rule: auto-apply is only safe standing on
// perfect tracking + undo.
//
// UNDO MEANS THE STATE COMES BACK, not that an opposite operation is performed.
// That distinction is the whole design. Doing the opposite is a new forward
// write: it earns a new id, it re-runs the rules meant for new records, and it
// can produce something that merely resembles what was there. So every change
// records what the record looked like BEFORE it and what it looked like AFTER,
// and undo puts the before back — by id, through the kind's restore seam, with
// no forward-write rule allowed a say, because the state being restored is one
// this workspace already held.
//
//   create → the record is removed
//   update → the whole prior row is written back (not only the fields sent:
//            a write's side effects are part of what it did)
//   delete → the SAME row returns, same id, so everything that pointed at it
//            still does. Only where a kind has no restore seam does it fall
//            back to recreating a copy, and then it says so.
//   action → recorded; undoable when the action handed back its inverse
//            (the kernel's registerUndo), not otherwise (a print, a device
//            command). Whether it ran without a confirm is a different
//            question, answered from its declaration (actionRunsUnconfirmed).
//
// Each change has its own id — that id is what an undo names — and each one
// carries the hash of what it produced, so "put this change back" can be
// checked rather than hoped: if the record no longer matches what this change
// left behind, something else has touched it since, and the revert says so.
// An undo is itself a ledger row (undo_of) — undoing an undo works.

import { addedSaid, type AddFound } from "./added-said.js";
import { createHash } from "node:crypto";
import type { Kysely } from "kysely";
import { actionSaid } from "./action-summary.js";
import { getTool, fetchKinds, resolveUpdatePath, resolveDeletePath, type KindRec, type WorkspaceApi } from "@cobblr/workspace-tools";
import { imageId, platform, pluralise } from "@cobblr/platform-contract";
import { isActionStep, type ActionUndoStep } from "@cobblr/platform-contract/action-undo";
import type { CoreAiDB } from "../db.js";

/** One write the chat asks the ledger to make. An action carries its id and
 *  arguments; whether it may be applied without a confirm is decided from its
 *  declaration by the caller (autoWriteMustHold), never here. */
export interface WriteRequest {
  tool: "create" | "update" | "delete" | "action";
  entity_kind: string;
  entity_id?: string;
  fields?: Record<string, unknown>;
  action_id?: string;
  undo_id?: string;
  args?: Record<string, unknown>;
  /** A create made through a tool other than create_record. `add_thing`
   *  (#4472) puts a thing through the scan inbox's intake and may file it;
   *  what it filed is ledgered as a create of that record, so the panel's
   *  Undo removes it like any other. */
  via?: "add_thing" | "file_inbox" | "put_back_scan" | "change_scan";
}

export interface BulkOutcome {
  ok: boolean;
  message: string;
  count: number;
  failed: string[];
  /** One per record that landed — a single Undo in the panel presses them all. */
  ledger_ids: string[];
  undoable: boolean;
  /** Where the batch put things, when one of its actions said. */
  destination?: { kind: string; label: string };
  /** Every record the batch changed or an action in it touched, named once,
   *  so the panel draws the result's names as chips like a single write's. */
  touched?: Array<{ kind: string; id: string; label: string; href?: string }>;
}

export interface WriteOutcome {
  ok: boolean;
  message: string;
  /** Why an undo stopped short, when it did — so a caller can offer the person
   *  the one thing that would get past it, named. Absent on success. */
  held?: "yours-now" | "has-contents" | "deleted-since";
  /** What was held back, and what is in the way, for that offer's wording. */
  label?: string;
  detail?: string;
  entity?: { kind: string; id?: string; label?: string };
  /** Records an action touched (a move names every record it moved), each
   *  with what a person calls it, so the panel can draw them as chips. A list
   *  is not a record and says where it opens (`href`). */
  touched?: Array<{ kind: string; id: string; label: string; href?: string }>;
  /** Where an action put things, so the card can offer to go there. */
  destination?: { kind: string; label: string };
  ledger_id?: string;
  parts?: Array<{ summary: string; ledger_id: string; undoable: boolean; undo?: { tool: string; args: Record<string, unknown> } }>;
  undoable?: boolean;
  /** It was asked for and a person has to say yes first: a delete over an
   *  assistant's connection. Nothing has changed. */
  waiting?: boolean;
  /** The steps the action handed back to put it back. */
  undo?: UndoStep[];
}

interface RecordImage {
  title?: string;
  name?: string;
  fields?: Record<string, unknown>;
  [k: string]: unknown;
}

async function imageOf(wsApi: WorkspaceApi, kind: string, id: string): Promise<RecordImage | null> {
  const r = await getTool("get_record")!.execute(wsApi, { kind, id });
  return r.ok ? (r.data as RecordImage) : null;
}

/** The state to come back to: the whole row where the kind can give one, the
 *  resolved view where it cannot.
 *
 *  These are not interchangeable. A resolved record publishes the fields a kind
 *  chooses to; notes and descriptions are commonly not among them. An undo
 *  built on the view silently drops those columns — it does not restore them
 *  and does not even see them change. Whichever is stored, the ledger keeps the
 *  label separately, so display never depends on which one this was. */
export async function stateOf(
  wsApi: WorkspaceApi,
  orgId: string | undefined,
  kind: string,
  id: string,
): Promise<Record<string, unknown> | null> {
  if (orgId) {
    const row = await platform()
      .entities.snapshot(orgId, kind, id)
      .catch(() => null);
    if (row) return row;
  }
  const img = await imageOf(wsApi, kind, id);
  return img ? ((img.fields ?? img) as Record<string, unknown>) : null;
}

/** A stable fingerprint of a record's state.
 *
 *  Keys sorted so two equal states hash equally whatever order they arrive in.
 *  `updated_at` is deliberately INCLUDED: a touch by anything else is exactly
 *  what this is here to notice. */
export function stateHash(image: unknown): string {
  const canon = (v: unknown): unknown => {
    if (v instanceof Date) return v.toISOString();
    if (Array.isArray(v)) return v.map(canon);
    if (v && typeof v === "object") {
      const o = v as Record<string, unknown>;
      return Object.keys(o)
        .sort()
        .reduce<Record<string, unknown>>((acc, k) => ((acc[k] = canon(o[k])), acc), {});
    }
    return v;
  };
  return createHash("sha256").update(JSON.stringify(canon(image) ?? null)).digest("hex").slice(0, 32);
}

export function recordStillMatches(current: Record<string, unknown> | null, after: Record<string, unknown> | null, hash: string | null): boolean {
  if (!current || !hash) return false;
  const now = stateHash(current);
  // Older fingerprints omitted Date values; the stored JSON image kept them.
  return now === hash || (!!after && now === stateHash(after));
}

function labelOfImage(img: RecordImage | null, fallback: string): string {
  return String(img?.title ?? img?.name ?? img?.fields?.title ?? img?.fields?.name ?? fallback);
}

/** The steps that put an action back, as it handed them back with its result,
 *  in order. None means this run cannot be undone from here. */
type UndoStep = ActionUndoStep;
function undoSteps(v: unknown): UndoStep[] | null {
  const list = Array.isArray(v) ? v : v && typeof v === "object" ? [v] : [];
  const steps = list.filter((u): u is UndoStep => {
    if (!u || typeof u !== "object") return false;
    const s = u as Record<string, unknown>;
    if (typeof s.action_id === "string") return !!s.args && typeof s.args === "object";
    return (s.tool === "delete" || s.tool === "update") && typeof s.entity_kind === "string" && typeof s.entity_id === "string";
  });
  return steps.length ? steps : null;
}

/** The write a step is, in the ledger's own terms. */
function stepWrite(step: UndoStep): WriteRequest {
  if (isActionStep(step)) {
    return {
      tool: "action",
      entity_kind: step.entity_kind ?? "",
      ...(step.entity_id ? { entity_id: step.entity_id } : {}),
      action_id: step.action_id,
      ...(step.undo_id ? { undo_id: step.undo_id } : {}),
      args: step.args,
    };
  }
  return { tool: step.tool, entity_kind: step.entity_kind, entity_id: step.entity_id, ...(step.fields ? { fields: step.fields } : {}) };
}
function undoHandedBack(data: unknown): UndoStep[] | null {
  return undoSteps((data as { undo?: unknown } | null)?.undo);
}

/** Where an action says it put things, if it said. */
function destinationOf(result: unknown): { kind: string; label: string } | null {
  const d = (result as { data?: { destination?: { kind?: unknown; label?: unknown } } } | null)?.data?.destination;
  if (!d || typeof d.kind !== "string" || typeof d.label !== "string") return null;
  return { kind: d.kind, label: d.label };
}

export function mayUndoWrite(row: { user_id: string }, userId: string, managesWorkspace: boolean): boolean {
  return row.user_id === userId || managesWorkspace;
}

/** Can this ledger row be undone? (Its own state + the kind's declared routes,
 *  or, for an action, the inverse it stored.) */
export function undoableOf(
  row: { tool: string; entity_kind: string; entity_id: string | null; undone_at: Date | null; before: unknown; payload?: unknown },
  kinds: Parameters<typeof resolveUpdatePath>[2],
): boolean {
  if (row.undone_at) return false;
  switch (row.tool) {
    case "create":
      return !!row.entity_id && resolveDeletePath(row.entity_kind, row.entity_id, kinds) !== null;
    case "update":
      return !!row.entity_id && !!row.before && resolveUpdatePath(row.entity_kind, row.entity_id, kinds) !== null;
    case "delete":
      return !!row.before; // recreate needs the image (create route re-checked at undo time)
    case "action":
      // An action is undoable when it handed back its inverse and the ledger
      // kept it. One with side effects the kernel cannot reverse never does.
      // Items filed out of the inbox go back into it.
      if (parseJsonb<{ via?: unknown }>(row.payload)?.via === "file_inbox") return true;
      // A scan item put back is taken back by restoring what the put-back recorded.
      // An inbox item tidied keeps the step that takes it back, when there is one.
      if (parseJsonb<{ via?: unknown }>(row.payload)?.via === "change_scan") return !!parseJsonb<{ undo?: unknown }>(row.payload)?.undo;
      if (parseJsonb<{ via?: unknown }>(row.payload)?.via === "put_back_scan") return !!parseJsonb<{ undo_revision?: unknown }>(row.payload)?.undo_revision;
      return !!undoSteps(parseJsonb<{ undo?: unknown }>(row.payload)?.undo);
    default:
      return false;
  }
}

/** Execute one write through the SHARED registry executors, capturing the
 *  before-image and recording the ledger row. The ONLY way chat writes run. */
/** One instruction, many records: "each rack should have Shelf 1 through 5".
 *
 *  Each record still goes through performWrite on its own — its own
 *  before-image, its own ledger row, its own undo — because that is what makes
 *  any of it reversible. What is shared is the REPORT: one sentence, and one
 *  set of handles the panel can offer as a single Undo.
 *
 *  Partial success is the normal case (a rack that already has two of the five
 *  shelves), so nothing is rolled back and nothing is hidden: the count that
 *  landed and the reasons the rest did not both come back. */
/** What a batch of writes says it did, in one sentence a person can check.
 *
 *  An ACTION says what it said. The verb-and-count sentence below was written
 *  for record writes, where the tool names the verb and the kind names the
 *  noun; an action has neither (its entity_kind is "", it runs on the
 *  workspace), and the first computed command to run one came back as
 *  "Added 1 ." for a move of three teas (2026-09-11). The action's handler
 *  had already written "Moved 3 records into Tea." and the sentence threw it
 *  away one line before the person. Pure, so it is tested without a ledger. */
export function bulkMessage(reqs: WriteRequest[], results: WriteOutcome[]): string {
  const done = results.filter((r) => r.ok);
  const failed = results.filter((r) => !r.ok);
  const allActions = reqs.length > 0 && reqs.every((r) => r.tool === "action");
  if (allActions) {
    const said = done.map((d) => d.message.trim()).filter(Boolean);
    const first = said[0] ?? "Done.";
    const head = said.length <= 1 ? first : `${first} ${said.slice(1).join(" ")}`;
    if (!failed.length) return head;
    return `${done.length ? `${head} ` : ""}${failed.length} could not be: ${failed[0]!.message}${failed.length > 1 ? ` (and ${failed.length - 1} more)` : ""}`;
  }
  // One instruction can span kinds ("delete duplicates" cleans locations AND
  // parts), and "Removed 2 locations" is wrong when one of them was a part.
  const kinds = new Set(reqs.map((r) => r.entity_kind));
  const noun = kinds.size === 1 ? (reqs[0]?.entity_kind?.split(":").pop() ?? "record") : "thing";
  const plural = done.length === 1 ? noun : pluralise(noun);
  // "Added 2 locations" is a lie when the two were deleted. One instruction is
  // one KIND of change, so the verb comes from what it did.
  const verb =
    reqs[0]?.tool === "delete" ? "Removed" : reqs[0]?.tool === "update" ? "Updated" : "Added";
  // "2 were already there" is the whole of what a person needs from the common
  // partial: asking for shelves 1-5 where two exist. Matching on the error CODE
  // (which this repo owns) rather than the sentence, and only collapsing when
  // every failure is that one - a mixed bag still shows a real reason.
  const dupes = failed.filter((f) => f.message.includes("(duplicate_sibling)"));
  const allDupes = failed.length > 0 && dupes.length === failed.length;
  return !failed.length
    ? `${verb} ${done.length} ${plural}.`
    : allDupes
      ? `${verb} ${done.length} ${plural}. ${failed.length} ${failed.length === 1 ? "was" : "were"} already there.`
      : `${verb} ${done.length} ${plural}. ${failed.length} could not be: ${failed[0]!.message}${failed.length > 1 ? ` (and ${failed.length - 1} more)` : ""}`;
}

export async function performWrites(
  wsApi: WorkspaceApi,
  db: Kysely<CoreAiDB>,
  userId: string,
  reqs: WriteRequest[],
  opts: { auto: boolean; orgId?: string; prompt?: string; turnId?: string },
): Promise<BulkOutcome> {
  const results: WriteOutcome[] = [];
  for (const r of reqs) results.push(await performWrite(wsApi, db, userId, r, opts));
  const done = results.filter((r) => r.ok);
  const failed = results.filter((r) => !r.ok);
  return {
    ok: done.length > 0,
    message: bulkMessage(reqs, results),
    count: done.length,
    failed: failed.map((f) => f.message),
    ledger_ids: done.map((d) => d.ledger_id).filter((id): id is string => !!id),
    undoable: done.every((d) => d.undoable !== false),
    ...(done.find((d) => d.destination)?.destination ? { destination: done.find((d) => d.destination)!.destination } : {}),
    ...(touchedBy(done).length ? { touched: touchedBy(done) } : {}),
  };
}

/** The records a set of outcomes name, once each: each write's own record and
 *  whatever its action reported touching. */
export function touchedBy(done: readonly WriteOutcome[]): Array<{ kind: string; id: string; label: string; href?: string }> {
  const out: Array<{ kind: string; id: string; label: string; href?: string }> = [];
  const seen = new Set<string>();
  for (const d of done) {
    const refs = [
      ...(d.entity?.id && d.entity.label ? [{ kind: d.entity.kind, id: d.entity.id, label: d.entity.label }] : []),
      ...(d.touched ?? []),
    ];
    for (const r of refs) {
      const key = `${r.kind} ${r.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(r);
    }
  }
  return out;
}

/** The records an action reports having touched, named. A handler says
 *  `touched: [{kind, id}]` (the move handler names every record it moved);
 *  the name is read here, from the record, so the chip says what a person
 *  calls it and never an id. A record that cannot be read is left out rather
 *  than shown as a chip to nowhere. */
async function touchedByAction(
  wsApi: WorkspaceApi,
  result: unknown,
): Promise<Array<{ kind: string; id: string; label: string; href?: string }>> {
  if (!result || typeof result !== "object") return [];
  const r = result as { touched?: unknown; data?: { touched?: unknown } };
  const raw = Array.isArray(r.touched) ? r.touched : Array.isArray(r.data?.touched) ? r.data!.touched : [];
  const out: Array<{ kind: string; id: string; label: string; href?: string }> = [];
  for (const t of raw.slice(0, 50) as Array<{ kind?: unknown; id?: unknown; label?: unknown; href?: unknown }>) {
    if (typeof t?.kind !== "string" || typeof t?.id !== "string") continue;
    // A list opens at its own address and has no record to read a name from.
    if (typeof t.href === "string" && t.href.startsWith("/") && typeof t.label === "string" && t.label.trim()) {
      out.push({ kind: t.kind, id: t.id, label: t.label.trim(), href: t.href });
      continue;
    }
    const label =
      typeof t.label === "string" && t.label.trim()
        ? t.label.trim()
        : labelOfImage(await imageOf(wsApi, t.kind, t.id).catch(() => null), "");
    if (label) out.push({ kind: t.kind, id: t.id, label });
  }
  return out;
}

export async function performWrite(
  wsApi: WorkspaceApi,
  db: Kysely<CoreAiDB>,
  userId: string,
  req: WriteRequest,
  opts: {
    auto: boolean;
    planKey?: { offer_id: string; line: number };
    /** Which workspace — needed to reach the kind's snapshot/restore seam.
     *  Without it a write still happens, it just cannot store the whole row,
     *  and the undo falls back to the resolved view. */
    orgId?: string;
    undoOf?: string;
    /** The message that asked for this, and the turn it belongs to. Recorded so
     *  a successful write and the sentence that caused it are one example, not
     *  two unrelated rows. Absent for an undo or a non-chat caller. */
    prompt?: string;
    turnId?: string;
  },
): Promise<WriteOutcome> {
  const { tool, entity_kind } = req;

  if (req.via === "change_scan") {
    // What a person does to an inbox item from its card (#6949), through the
    // card's own route; the tool says the step that takes it back, if any.
    const r = await getTool("change_scan_item")!.execute(wsApi, req.args ?? {});
    if (!r.ok) return { ok: false, message: r.error ?? "The inbox item was not changed." };
    const out = (r.data ?? {}) as { id?: string; name?: string | null; undo?: unknown };
    const step = String(req.args?.do ?? "");
    const label = out.name ? `Inbox: ${step} “${out.name}”` : `Inbox: ${step}`;
    const undo = out.undo && typeof out.undo === "object" ? out.undo : null;
    const row = await db
      .insertInto("core_ai_chat_writes")
      .values({
        ...(opts.planKey ? { plan_offer_id: opts.planKey.offer_id, plan_line: opts.planKey.line } : {}),
        user_id: userId,
        tool: "action",
        entity_kind: "",
        entity_id: null,
        entity_label: label,
        before: null,
        payload: JSON.stringify({ via: "change_scan", args: req.args ?? {}, undo }) as unknown,
        auto_applied: opts.auto,
        prompt: opts.prompt ?? null,
        turn_id: opts.turnId ?? null,
        undone_at: null,
        undo_of: opts.undoOf ?? null,
      })
      .returning("id")
      .executeTakeFirst();
    return { ok: true, message: `Done: ${step} on the inbox item.`, ledger_id: row?.id, undoable: !!undo };
  }

  if (req.via === "put_back_scan") {
    // A scan inbox item put back as an earlier step found it (#6100). The
    // put-back records the item first, so its Undo restores that.
    const r = await getTool("put_back_scan_item")!.execute(wsApi, req.args ?? {});
    if (!r.ok) return { ok: false, message: r.error ?? "Nothing was put back." };
    const out = r.data as { id?: string; name?: string | null; undo_revision?: string | null };
    const label = out.name ? `Put back “${out.name}”` : "Put back a scan item";
    const row = await db
      .insertInto("core_ai_chat_writes")
      .values({
        ...(opts.planKey ? { plan_offer_id: opts.planKey.offer_id, plan_line: opts.planKey.line } : {}),
        user_id: userId,
        tool: "action",
        entity_kind: "",
        entity_id: null,
        entity_label: label,
        before: null,
        payload: JSON.stringify({ via: "put_back_scan", item_id: out.id ?? String(req.args?.id ?? ""), undo_revision: out.undo_revision ?? null }) as unknown,
        auto_applied: opts.auto,
        prompt: opts.prompt ?? null,
        turn_id: opts.turnId ?? null,
        undone_at: null,
        undo_of: opts.undoOf ?? null,
      })
      .returning("id")
      .executeTakeFirst();
    return {
      ok: true,
      message: out.name ? `Put back as “${out.name}”.` : "Put back as it was.",
      ledger_id: row?.id,
      undoable: !!out.undo_revision,
    };
  }

  if (tool === "action") {
    const r = await getTool("invoke_action")!.execute(wsApi, {
      action_id: req.action_id ?? "",
      ...(req.undo_id ? { undo_id: req.undo_id } : {}),
      entity_kind,
      entity_id: req.entity_id ?? "",
      args: req.args,
    });
    if (!r.ok) return { ok: false, message: r.error ?? "Action failed." };
    const undo = undoHandedBack(r.data);
    const row = await db
      .insertInto("core_ai_chat_writes")
      .values({
        ...(opts.planKey ? { plan_offer_id: opts.planKey.offer_id, plan_line: opts.planKey.line } : {}),
        user_id: userId,
        tool: "action",
        entity_kind,
        entity_id: req.entity_id ?? null,
        entity_label: req.action_id ?? "",
        before: null,
        payload: JSON.stringify({ action_id: req.action_id, args: req.args ?? null, ...(undo ? { undo } : {}) }) as unknown,
        auto_applied: opts.auto,
        prompt: opts.prompt ?? null,
        turn_id: opts.turnId ?? null,
        undone_at: null,
        undo_of: opts.undoOf ?? null,
      })
      .returning("id")
      .executeTakeFirst();
    if (opts.planKey && row?.id && undo) {
      const expected: Array<{ kind: string; id: string; state: Record<string, unknown> | null }> = [];
      for (const inverse of undo) {
        if (inverse.entity_kind && inverse.entity_id) expected.push({ kind: inverse.entity_kind, id: inverse.entity_id, state: await stateOf(wsApi, opts.orgId, inverse.entity_kind, inverse.entity_id).catch(() => null) });
      }
      await db.updateTable("core_ai_chat_writes").set({ payload: JSON.stringify({ action_id: req.action_id, args: req.args ?? null, undo, undo_expected: expected }) as unknown }).where("id", "=", row.id).execute();
    }
    // What the action itself said it did, rather than a tick with no sentence.
    const touched = await touchedByAction(wsApi, (r.data as { result?: unknown } | undefined)?.result);
    const destination = destinationOf((r.data as { result?: unknown } | undefined)?.result);
    // The record it ran on, named, the way a create's or an update's outcome
    // names its record: the card draws it even when the action's own sentence
    // ("Done.") does not.
    const ranOn =
      req.entity_id && entity_kind
        ? labelOfImage(await imageOf(wsApi, entity_kind, req.entity_id).catch(() => null), "")
        : "";
    return {
      ok: true,
      ...(ranOn ? { entity: { kind: entity_kind, id: req.entity_id, label: ranOn } } : {}),
      // The card never promises more than the ledger can do: a run that handed
      // back no way back says so beside what it did.
      message: undo
        ? actionSaid((r.data as { result?: unknown } | undefined)?.result)
        : `${actionSaid((r.data as { result?: unknown } | undefined)?.result)} Cannot be undone from here.`,
      ...(touched.length ? { touched } : {}),
      ...(destination ? { destination } : {}),
      ledger_id: row?.id,
      // Undoable exactly when the action handed back its inverse; the row
      // carries it, and undoWrite runs it.
      undoable: !!undo,
      ...(undo ? { undo } : {}),
    };
  }

  if (tool === "create" && req.via === "file_inbox") {
    // Inbox items filed into one list: one change, so one Undo puts every
    // one of them back in the inbox (the inbox's own unconfirm, which takes
    // the record it made back off the list).
    const r = await getTool("file_inbox_items")!.execute(wsApi, req.args ?? {});
    if (!r.ok) return { ok: false, message: r.error ?? "Nothing was filed." };
    const out = r.data as { list?: { label?: string }; filed?: Array<{ item_id: string; entity_id: string; entity_kind: string; name: string }>; failed?: Array<{ item_id: string; reason: string }> };
    const filed = out.filed ?? [];
    const failed = out.failed ?? [];
    const label = out.list?.label ?? "the list";
    const row = await db
      .insertInto("core_ai_chat_writes")
      .values({
        ...(opts.planKey ? { plan_offer_id: opts.planKey.offer_id, plan_line: opts.planKey.line } : {}),
        user_id: userId,
        tool: "action",
        entity_kind: "",
        entity_id: null,
        entity_label: `Filed into ${label}`,
        before: null,
        payload: JSON.stringify({ via: "file_inbox", list: label, filed }) as unknown,
        auto_applied: opts.auto,
        prompt: opts.prompt ?? null,
        turn_id: opts.turnId ?? null,
        undone_at: null,
        undo_of: opts.undoOf ?? null,
      })
      .returning("id")
      .executeTakeFirst();
    const parts = opts.planKey ? await keepFiledReceipts(db, userId, opts.planKey.offer_id, opts.planKey.line, filed) : [];
    const n = filed.length;
    return {
      ...(parts.length ? { parts } : {}),
      ok: true,
      message: `Filed ${n === 1 ? "1 item" : `${n} items`} into ${label}.${failed.length ? ` ${failed.length} could not be: ${failed[0]!.reason}` : ""}`,
      touched: filed.filter((f) => f.entity_id).map((f) => ({ kind: f.entity_kind, id: f.entity_id, label: f.name || "a record" })),
      ledger_id: row?.id,
      undoable: true,
    };
  }

  if (tool === "create" && req.via === "add_thing") {
    const r = await getTool("add_thing")!.execute(wsApi, req.args ?? {});
    if (!r.ok) return { ok: false, message: r.error ?? "The add did not go through." };
    const found = r.data as AddFound & { item_id?: string; filed?: { entity_id: string | null; entity_kind: string | null } | null };
    const label = String(found.name ?? (req.args?.name as string | undefined) ?? "the thing");
    const filed = found.filed?.entity_id && found.filed.entity_kind ? { id: found.filed.entity_id, kind: found.filed.entity_kind } : null;
    // Left in the inbox, nothing in the workspace's records changed: the
    // inbox row is the person's to file or discard, so there is no undo here.
    const said = addedSaid(found, label, req.args?.file === true);
    if (!filed) return { ok: true, message: said };
    const row = await db
      .insertInto("core_ai_chat_writes")
      .values({
        ...(opts.planKey ? { plan_offer_id: opts.planKey.offer_id, plan_line: opts.planKey.line } : {}),
        user_id: userId,
        tool: "create",
        entity_kind: filed.kind,
        entity_id: filed.id,
        entity_label: label,
        before: null,
        after: null,
        after_hash: null,
        payload: JSON.stringify({ via: "add_thing", item_id: found.item_id ?? null, args: req.args ?? {} }) as unknown,
        auto_applied: opts.auto,
        prompt: opts.prompt ?? null,
        turn_id: opts.turnId ?? null,
        undone_at: null,
        undo_of: opts.undoOf ?? null,
      })
      .returning("id")
      .executeTakeFirst();
    await enrichReceipt(db, wsApi, opts.orgId, row?.id, filed.kind, filed.id);
    return {
      ok: true,
      message: said,
      entity: { kind: filed.kind, id: filed.id, label },
      ledger_id: row?.id,
      undoable: true,
    };
  }

  if (tool === "create") {
    const r = await getTool("create_record")!.execute(wsApi, { kind: entity_kind, fields: req.fields ?? {} });
    if (!r.ok) return { ok: false, message: r.error ?? "Create failed." };
    const created = r.data as { id?: string; name?: string; title?: string };
    const label = String(created.title ?? created.name ?? req.fields?.title ?? req.fields?.name ?? entity_kind);
    // Read the record back rather than trusting the create's echo: what the
    // row actually IS, defaults and derived columns included, is what a later
    // undo has to compare against.
    const row = await db
      .insertInto("core_ai_chat_writes")
      .values({
        ...(opts.planKey ? { plan_offer_id: opts.planKey.offer_id, plan_line: opts.planKey.line } : {}),
        user_id: userId,
        tool: "create",
        entity_kind,
        entity_id: created.id ? String(created.id) : null,
        entity_label: label,
        before: null,
        after: null,
        after_hash: null,
        payload: JSON.stringify(req.fields ?? {}) as unknown,
        auto_applied: opts.auto,
        prompt: opts.prompt ?? null,
        turn_id: opts.turnId ?? null,
        undone_at: null,
        undo_of: opts.undoOf ?? null,
      })
      .returning("id")
      .executeTakeFirst();
    await enrichReceipt(db, wsApi, opts.orgId, row?.id, entity_kind, created.id ? String(created.id) : null);
    return {
      ok: true,
      message: `Created ${label}.`,
      entity: { kind: entity_kind, id: created.id ? String(created.id) : undefined, label },
      ledger_id: row?.id,
      undoable: !!created.id,
    };
  }

  // update / delete need the record's id + a before-image FIRST.
  const id = String(req.entity_id ?? "");
  if (!id) return { ok: false, message: "Missing record id." };
  const view = await imageOf(wsApi, entity_kind, id);
  if (!view) return { ok: false, message: "Couldn't read the record before changing it: nothing was done." };
  const label = labelOfImage(view, id);
  // The label comes from the view (it knows what a person calls this); the
  // STATE comes from the row.
  const before = ((await stateOf(wsApi, opts.orgId, entity_kind, id)) ?? view) as RecordImage;

  if (tool === "update") {
    const r = await getTool("update_record")!.execute(wsApi, { kind: entity_kind, id, fields: req.fields ?? {} });
    if (!r.ok) return { ok: false, message: r.error ?? "Update failed." };
    const row = await db
      .insertInto("core_ai_chat_writes")
      .values({
        ...(opts.planKey ? { plan_offer_id: opts.planKey.offer_id, plan_line: opts.planKey.line } : {}),
        user_id: userId,
        tool: "update",
        entity_kind,
        entity_id: id,
        entity_label: label,
        before: JSON.stringify(before) as unknown,
        after: null,
        after_hash: null,
        payload: JSON.stringify(req.fields ?? {}) as unknown,
        auto_applied: opts.auto,
        prompt: opts.prompt ?? null,
        turn_id: opts.turnId ?? null,
        undone_at: null,
        undo_of: opts.undoOf ?? null,
      })
      .returning("id")
      .executeTakeFirst();
    await enrichReceipt(db, wsApi, opts.orgId, row?.id, entity_kind, id);
    return { ok: true, message: "Updated.", entity: { kind: entity_kind, id, label }, ledger_id: row?.id, undoable: true };
  }

  // delete
  if (!opts.orgId) return { ok: false, message: "The workspace is needed before deleting a record." };
  const r = await getTool("delete_record")!.execute(wsApi, { kind: entity_kind, id });
  if (!r.ok) return { ok: false, message: r.error ?? "Delete failed." };
  const held = r.data as { waiting_for_person?: unknown; message?: unknown } | null;
  if (held?.waiting_for_person === true) {
    return { ok: true, waiting: true, message: typeof held.message === "string" ? held.message : `Deleting ${label} waits for the person's yes.`, undoable: false };
  }
  const row = await db
    .insertInto("core_ai_chat_writes")
    .values({
      ...(opts.planKey ? { plan_offer_id: opts.planKey.offer_id, plan_line: opts.planKey.line } : {}),
      user_id: userId,
      tool: "delete",
      entity_kind,
      entity_id: id,
      entity_label: label,
      before: null,
      // There is no after-state to compare: the record is gone. A restore that
      // finds something back at that id learns it from the id being taken.
      after: null,
      after_hash: null,
      payload: JSON.stringify({ deletion_id: (await platform().deletedRecords.get(opts.orgId, entity_kind, id))?.id ?? null }) as unknown,
      auto_applied: opts.auto,
      undone_at: null,
      undo_of: opts.undoOf ?? null,
    })
    .returning("id")
    .executeTakeFirst();
  return { ok: true, message: `Deleted ${label}.`, entity: { kind: entity_kind, id, label }, ledger_id: row?.id, undoable: true };
}

/** A record's own fields as they were, for a route that merges them: a key the
 *  write added is sent as null, which removes it. Left out, it would stay. */
export function ownFieldsBack(before: unknown, written: unknown): Record<string, unknown> {
  const bag = (v: unknown) => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
  const was = bag(before);
  return { ...Object.fromEntries(Object.keys(bag(written)).filter((k) => !(k in was)).map((k) => [k, null])), ...was };
}

/** The part of a stored row the kind's write routes take: its declared
 *  fields, its custom fields, and an explicit `metadata`. A before-image
 *  also holds derived columns (a search index, timestamps), and a write
 *  route refuses a name it does not own, so an undo that sends the image
 *  back whole fails on a column nobody set. Kinds unreadable: unchanged,
 *  and the route's own refusal says which name. */
async function settableOnly(wsApi: WorkspaceApi, kind: string, cols: Record<string, unknown>): Promise<Record<string, unknown>> {
  const kinds = await fetchKinds(wsApi).catch(() => [] as KindRec[]);
  const rec = kinds.find((k) => k.id === kind);
  if (!rec) return cols;
  const settable = new Set([...(rec.fields ?? []).filter((f) => !f.readOnly).map((f) => f.name), ...(rec.custom_fields ?? []).map((f) => f.name), "metadata"]);
  return Object.fromEntries(Object.entries(cols).filter(([k]) => settable.has(k)));
}

/** Put a stored row back through the kind's own restore seam.
 *
 *  False means this kind has no seam yet, NOT that the undo failed — the caller
 *  falls back to a forward write and says which of the two it did, because
 *  "restored" and "made you a new one that looks the same" are different
 *  promises and only one of them keeps a child pointing at its parent. */
/** Which columns differ, ignoring the ones that move on their own.
 *
 *  `updated_at` changes on every touch including ones that changed nothing a
 *  person would recognise, so a difference there alone is not evidence anybody
 *  edited anything. */
function changedColumns(a: Record<string, unknown>, b: Record<string, unknown>): string[] {
  const skip = new Set(["updated_at", "id"]);
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  const out: string[] = [];
  for (const k of keys) {
    if (skip.has(k)) continue;
    if (JSON.stringify(a[k]) !== JSON.stringify(b[k])) out.push(k);
  }
  return out;
}

/** The record's own columns, with the id put back on.
 *
 *  A resolved record wraps its columns in `fields` and carries the id beside
 *  them, so unwrapping loses exactly the one thing a restore is keyed by — and
 *  the restore then declines, quietly, and the caller recreates a copy instead.
 *  That is the whole difference between "your shelf is back" and "here is a new
 *  shelf that looks like it". */
function imageWithId(before: RecordImage, entityId: string | null): Record<string, unknown> {
  const cols = (before.fields ?? before) as Record<string, unknown>;
  const id = imageId(cols) ?? imageId(before as Record<string, unknown>) ?? entityId;
  return id ? { ...cols, id } : cols;
}

async function restoreState(
  orgId: string,
  kind: string,
  image: Record<string, unknown>,
): Promise<boolean> {
  if (!imageId(image)) return false;
  try {
    return await platform().entities.restore(orgId, kind, image);
  } catch {
    // A seam that exists and threw is a real failure; report it as "no restore"
    // so the caller falls back rather than telling the user it worked.
    return false;
  }
}

function parseJsonb<T>(v: unknown): T | null {
  if (v == null) return null;
  if (typeof v === "object") return v as T;
  try {
    return JSON.parse(String(v)) as T;
  } catch {
    return null;
  }
}

/** An undo that came to a delete a person has to agree to first. Nothing was
 *  put back, so the change keeps its Undo and is not called undone. */
const notPutBackYet = (r: WriteOutcome): WriteOutcome => ({ ok: false, waiting: true, message: r.message });

/** Revert one ledger row. The undo runs through performWrite itself, so it is
 *  ledgered too (undo_of) — undoing an undo works. */
export async function undoWrite(
  wsApi: WorkspaceApi,
  db: Kysely<CoreAiDB>,
  userId: string,
  writeId: string,
  orgId: string,
  /** Go through with the ones that were held back.
   *
   *  The guards below exist because an undo must not take back what a PERSON
   *  did after Cobb. That is a rule about what the software decides on its
   *  own, not a rule about what a person may ask for — so the same person, told
   *  exactly what is in the way, can say "yes, those too". Every forced step is
   *  a ledger row like any other, so this too can be undone. */
  force = false,
): Promise<WriteOutcome> {
  const row = await db
    .selectFrom("core_ai_chat_writes")
    .selectAll()
    .where("id", "=", writeId)
    .executeTakeFirst();
  if (!row) return { ok: false, message: "No such change." };
  const managesWorkspace = row.user_id !== userId && await platform().auth.userHasRole({ orgId, userId, minRole: "admin" });
  if (!mayUndoWrite(row, userId, managesWorkspace)) {
    return { ok: false, message: "You can undo your own changes. Only an owner, an admin or an editor can undo another person's change." };
  }
  if (row.undone_at) return { ok: false, message: "Already undone." };
  if ((row.tool === "create" || row.tool === "update") && !row.after_hash && !force) return { ok: false, message: "The write succeeded but its saved state could not be verified. Review this record before undoing it." };

  const before = parseJsonb<RecordImage>(row.before);
  const payload = parseJsonb<Record<string, unknown>>(row.payload);
  let outcome: WriteOutcome;

  // Is this change still the last word on that record?
  //
  // Undo means "take back what COBB did", and a person who edited the same
  // record afterwards has said something more recent than either of them. So
  // an undo never overwrites a value a person set after the change it is
  // undoing: it puts back the fields that are still as Cobb left them, leaves
  // the ones that are not, and names them.
  const after = parseJsonb<Record<string, unknown>>(row.after);
  const current = row.entity_id ? await stateOf(wsApi, orgId, row.entity_kind, row.entity_id) : null;
  const goneSince = !!row.entity_id && !!row.after_hash && current === null;
  const untouched = recordStillMatches(current, after, row.after_hash);

  // You deleted it yourself. Putting it back is not undoing Cobb's change, it
  // is undoing YOURS — and nobody asked for that.
  if (goneSince && row.tool !== "create") {
    // Nothing to offer here: there is no version of "go through with it" that
    // does anything, short of resurrecting a record its owner deleted.
    return {
      ok: false,
      held: "deleted-since",
      message: `${row.entity_label} has been deleted since, so there is nothing to put back. Undoing that deletion is a separate step.`,
    };
  }

  if (row.tool === "action" && payload?.via === "change_scan") {
    // The step the tool handed back: another tidy (an edit, a restore, an
    // uncombine) or a put-back of the item's newest change (a lookup again).
    const undo = (payload.undo ?? null) as { put_back?: unknown } & Record<string, unknown> | null;
    if (!undo) return { ok: false, message: "This change kept nothing to undo it with." };
    const r = typeof undo.put_back === "string"
      ? await getTool("put_back_scan_item")!.execute(wsApi, { id: undo.put_back })
      : await getTool("change_scan_item")!.execute(wsApi, undo);
    if (!r.ok) return { ok: false, message: r.error ?? "The inbox item could not be put back the way it was." };
    await db.updateTable("core_ai_chat_writes").set({ undone_at: new Date() }).where("id", "=", row.id).execute();
    return { ok: true, message: "Undid the change to the inbox item." };
  }

  if (row.tool === "action" && payload?.via === "put_back_scan") {
    const item = typeof payload.item_id === "string" ? payload.item_id : "";
    const rev = typeof payload.undo_revision === "string" ? payload.undo_revision : "";
    if (!item || !rev) return { ok: false, message: "This put-back kept nothing to undo it with." };
    const back = await wsApi
      .request("POST", `/modules/core-scan/inbox/${encodeURIComponent(item)}/revisions/${encodeURIComponent(rev)}/restore`, {})
      .catch(() => null);
    if (!back || back.status >= 400) return { ok: false, message: "The scan item could not be put back the way it was." };
    await db.updateTable("core_ai_chat_writes").set({ undone_at: new Date() }).where("id", "=", row.id).execute();
    return { ok: true, message: "Undid the put-back." };
  }

  if (row.tool === "action" && payload?.via === "file_inbox") {
    // Back to the inbox, each one through the inbox's own unconfirm, which
    // takes the record it made back off the list.
    if (row.plan_offer_id && row.plan_line !== null && row.plan_part === 0) {
      const parts = await db.selectFrom("core_ai_chat_writes").select(["id", "undone_at"])
        .where("plan_offer_id", "=", row.plan_offer_id).where("plan_line", "=", row.plan_line).where("plan_part", ">", 0).orderBy("plan_part", "desc").execute();
      if (parts.length) {
        const results: WriteOutcome[] = [];
        for (const part of parts) if (!part.undone_at) results.push(await undoWrite(wsApi, db, userId, part.id, orgId, force));
        if (results.some((r) => !r.ok)) return { ok: false, message: results.map((r) => r.message).join(" ") };
        await db.updateTable("core_ai_chat_writes").set({ undone_at: new Date() }).where("id", "=", row.id).execute();
        return { ok: true, message: "Put the filed items back in the inbox." };
      }
    }
    const filed = (Array.isArray(payload.filed) ? payload.filed : []) as Array<{ item_id?: string; name?: string }>;
    const stuck: string[] = [];
    if (payload.undo_item_started) return { ok: false, message: "It is not known whether the last item was put back. Review the inbox; it was not repeated." };
    const remaining = [...filed];
    for (const f of filed) {
      if (!f.item_id) continue;
      await db.updateTable("core_ai_chat_writes").set({ payload: JSON.stringify({ ...payload, filed: remaining, undo_item_started: f.item_id }) as unknown }).where("id", "=", row.id).execute();
      const back = await wsApi.request("POST", `/modules/core-scan/inbox/${encodeURIComponent(f.item_id)}/unconfirm`, {});
      if (back.status >= 400) stuck.push(f.name || "an item");
      else remaining.splice(remaining.indexOf(f), 1);
      await db.updateTable("core_ai_chat_writes").set({ payload: JSON.stringify({ ...payload, filed: remaining, undo_item_started: null }) as unknown }).where("id", "=", row.id).execute();
    }
    const n = filed.length - stuck.length;
    if (stuck.length) return { ok: false, message: `Put ${n} back in the inbox; ${stuck.join(", ")} could not be.` };
    await db.updateTable("core_ai_chat_writes").set({ undone_at: new Date() }).where("id", "=", row.id).execute();
    return { ok: true, message: `Put ${n === 1 ? "1 item" : `${n} items`} back in the scan inbox.` };
  }

  switch (row.tool) {
    case "create": {
      if (!row.entity_id) return { ok: false, message: "This create can't be undone (no record id)." };
      // You have since made this record yours: put a note on it, filed
      // something in it, renamed it. Undoing the create would delete all of
      // that, which is not "take back what Cobb did" — it is taking back what
      // YOU did as well. So it stays, and says why.
      const yourEdits = current && after ? changedColumns(after, current) : [];
      if (yourEdits.length > 0 && !force) {
        return {
          ok: false,
          held: "yours-now",
          label: row.entity_label,
          detail: yourEdits.join(", "),
          message: `${row.entity_label} has been changed since Cobb made it (${yourEdits.join(", ")}), so it was left alone.`,
        };
      }
      // A delete is not local. This table cascades to children, so removing the
      // rack an untouched undo just spared a shelf inside would delete that
      // shelf anyway — one step later, and with nothing said. Whatever still
      // lives in it is checked before, not after.
      const wouldTake = await platform()
        .entities.dependents(orgId, row.entity_kind, row.entity_id)
        .catch(() => null);
      if (wouldTake && wouldTake.length > 0 && !force) {
        const names = wouldTake.slice(0, 3).join(", ");
        const more = wouldTake.length > 3 ? ` and ${wouldTake.length - 3} more` : "";
        return {
          ok: false,
          held: "has-contents",
          label: row.entity_label,
          detail: `${names}${more}`,
          message: `${row.entity_label} still has ${names}${more} in it, so it was left alone. Removing it would have taken ${wouldTake.length === 1 ? "that" : "those"} with it.`,
        };
      }

      // Already gone — you deleted it yourself. The end state is the one the
      // undo was going to produce, so it is done, not failed.
      if (goneSince || current === null) {
        await db.updateTable("core_ai_chat_writes").set({ undone_at: new Date() }).where("id", "=", row.id).execute();
        return { ok: true, message: `${row.entity_label} was already gone.` };
      }
      outcome = await performWrite(
        row.plan_offer_id && after ? undoApiWithBaseline(wsApi, (after.fields ?? after) as Record<string, unknown>) : wsApi,
        db,
        userId,
        { tool: "delete", entity_kind: row.entity_kind, entity_id: row.entity_id },
        { auto: false, orgId, undoOf: row.id },
      );
      if (outcome.waiting) return notPutBackYet(outcome);
      break;
    }
    case "update": {
      if (!row.entity_id || !before) return { ok: false, message: "This update can't be undone (no before-image)." };
      if (row.plan_offer_id && after && current) {
        const previous = (before.fields ?? before) as Record<string, unknown>;
        const expected = (after.fields ?? after) as Record<string, unknown>;
        const fields = await settableOnly(wsApi, row.entity_kind, {
          ...ownFieldsBack(previous, expected),
          ...("metadata" in previous || "metadata" in expected ? { metadata: ownFieldsBack(previous.metadata, expected.metadata) } : {}),
        });
        const safe = undoApiWithBaseline(wsApi, expected);
        outcome = await performWrite(safe, db, userId, { tool: "update", entity_kind: row.entity_kind, entity_id: row.entity_id, fields }, { auto: false, orgId, undoOf: row.id });
        break;
      }
      // The WHOLE prior row goes back, not only the keys the write sent: a
      // write's side effects (a recomputed depth, a denormalised field, a
      // timestamp another rule keys off) are part of what it did, and leaving
      // them behind is how "undone" ends up meaning "mostly undone".
      // Nothing else has touched it: the whole row goes back, exactly.
      const restored = untouched && (await restoreState(orgId, row.entity_kind, imageWithId(before, row.entity_id)));
      if (restored) {
        outcome = { ok: true, message: `Put ${row.entity_label} back.`, entity: { kind: row.entity_kind, id: row.entity_id } };
      } else if (current && after) {
        // Something did. Put back only what is still as Cobb left it.
        const beforeCols = imageWithId(before, row.entity_id);
        const revert: Record<string, unknown> = {};
        const yours: string[] = [];
        for (const k of Object.keys(after)) {
          if (k === "id" || k === "updated_at") continue;
          const cobbChangedIt = JSON.stringify(after[k]) !== JSON.stringify(beforeCols[k]);
          if (!cobbChangedIt) continue;
          if (JSON.stringify(current[k]) === JSON.stringify(after[k])) revert[k] = beforeCols[k] ?? null;
          else yours.push(k);
        }
        if (Object.keys(revert).length === 0 && !force) {
          outcome = {
            ok: false,
            held: "yours-now",
            label: row.entity_label,
            detail: yours.join(" and ") || "it",
            message: `Nothing to put back on ${row.entity_label}: you have changed ${yours.join(" and ") || "it"} since, and that is more recent than what Cobb did.`,
          };
        } else if (force && yours.length) {
          // Asked for explicitly: Cobb's whole prior row goes back, including
          // over the fields a person changed afterwards. Ledgered, so pressing
          // undo on THIS puts their version back.
          const ok = await restoreState(orgId, row.entity_kind, imageWithId(before, row.entity_id));
          outcome = ok
            ? { ok: true, message: `Put ${row.entity_label} back, including the ${yours.join(" and ")} you had changed.` }
            : { ok: false, message: `Couldn't put ${row.entity_label} back.` };
        } else {
          const merged = { ...current, ...revert };
          const ok = await restoreState(orgId, row.entity_kind, imageWithId(merged as RecordImage, row.entity_id));
          if (!ok) {
            // Through the kind's own update route, which takes the fields a
            // person can set and refuses any other name. A column the write
            // changed as a side effect (a search index, a derived total) is
            // recomputed from the fields that go back, not written.
            outcome = await performWrite(
              wsApi,
              db,
              userId,
              { tool: "update", entity_kind: row.entity_kind, entity_id: row.entity_id, fields: await settableOnly(wsApi, row.entity_kind, { ...revert, ...("metadata" in revert ? { metadata: ownFieldsBack(revert.metadata, after.metadata) } : {}) }) },
              { auto: false, orgId, undoOf: row.id },
            );
          } else {
            outcome = { ok: true, message: `Put ${row.entity_label} back.`, entity: { kind: row.entity_kind, id: row.entity_id } };
          }
          if (outcome.ok && yours.length) {
            outcome.message += ` Left the ${yours.join(" and ")} as you set ${yours.length > 1 ? "them" : "it"}.`;
          }
        }
      } else {
        // No restore seam for this kind: the honest fallback is the old
        // behaviour, and it only claims what it did.
        const changedKeys = Object.keys(payload ?? {});
        const fields: Record<string, unknown> = {};
        for (const k of changedKeys) {
          const was = (before.fields ?? before)[k];
          fields[k] = k === "metadata" ? ownFieldsBack(was, payload?.metadata) : was ?? null;
        }
        outcome = await performWrite(
          wsApi,
          db,
          userId,
          { tool: "update", entity_kind: row.entity_kind, entity_id: row.entity_id, fields },
          { auto: false, orgId, undoOf: row.id },
        );
        if (outcome.ok) outcome.message = `Put back the fields that were changed on ${row.entity_label}.`;
      }
      break;
    }
    case "delete": {
      const kept = row.entity_id ? await platform().deletedRecords.get(orgId, row.entity_kind, row.entity_id) : null;
      if (payload?.deletion_id) {
        if (!kept || kept.id !== payload.deletion_id) return { ok: false, message: "That record is no longer in Recently deleted." };
        try {
          const restored = await platform().deletedRecords.restore(orgId, row.entity_kind, row.entity_id!, payload.deletion_id as string);
          outcome = restored ? { ok: true, message: `Put ${row.entity_label} back.`, entity: { kind: row.entity_kind, id: row.entity_id! } } : { ok: false, message: "That record is no longer in Recently deleted." };
        } catch (err) { return { ok: false, message: (err as Error).message }; }
      } else if (before) {
        const restored = await restoreState(orgId, row.entity_kind, imageWithId(before, row.entity_id));
        outcome = restored ? { ok: true, message: `Put ${row.entity_label} back.` } : { ok: false, message: `Couldn't put ${row.entity_label} back.` };
      } else return { ok: false, message: "That record is no longer in Recently deleted." };
      break;
    }
    case "action": {
      // Run the steps the action handed back, each a write of its own: it is
      // ledgered, its own inverse is the original again, and the message is
      // what the inverse said ("Moved 3 records into Inventory."). A step
      // that fails stops the rest, and says which.
      const steps = undoSteps(parseJsonb<{ undo?: unknown }>(row.payload)?.undo);
      if (!steps) return { ok: false, message: "This action did not say how it is undone." };
      if (row.plan_offer_id && !(payload?.undo_expected as unknown[] | undefined)?.length && steps.some((s) => !isActionStep(s) || !s.undo_id)) return { ok: false, message: "This action kept no checked records or issued Undo handle. Review it separately." };
      const said: string[] = [];
      let last: WriteOutcome | null = null;
      const progress = (payload?.undo_progress ?? []) as Array<"started" | "done" | null>;
      const save = async () => { await db.updateTable("core_ai_chat_writes").set({ payload: JSON.stringify({ ...payload, undo_progress: progress }) as unknown }).where("id", "=", row.id).execute(); };
      for (const [index, step] of steps.entries()) {
        if (progress[index] === "done") { said.push(`Inverse ${index + 1} was already put back.`); continue; }
        if (progress[index] === "started") return { ok: false, message: `${said.join(" ")} It is not known whether inverse ${index + 1} was done. Review its record; it was not repeated.` };
        const expected = (payload?.undo_expected ?? []) as Array<{ kind: string; id: string; state: Record<string, unknown> | null }>;
        if (row.plan_offer_id && expected.length) {
          for (const record of expected) {
            const now = await stateOf(wsApi, orgId, record.kind, record.id);
            if (!record.state || !now || stateHash(now) !== stateHash(record.state)) return { ok: false, message: `${said.join(" ")} A record changed after the action; its remaining inverses were left alone.` };
          }
        }
        progress[index] = "started";
        await save();
        const baseline = expected.find((r) => r.kind === step.entity_kind && r.id === step.entity_id)?.state;
        last = await performWrite(baseline ? undoApiWithBaseline(wsApi, (baseline.fields ?? baseline) as Record<string, unknown>) : wsApi, db, userId, stepWrite(step), { auto: false, orgId, undoOf: row.id });
        if (!last.ok || last.waiting) {
          progress[index] = null; await save();
          if (last.waiting) return notPutBackYet(last);
          return { ok: false, message: `${said.join(" ")} Could not put back inverse ${index + 1}: ${last.message}` };
        }
        for (const record of expected) record.state = await stateOf(wsApi, orgId, record.kind, record.id).catch(() => null);
        if (payload) payload.undo_expected = expected;
        progress[index] = "done"; await save();
        said.push(`${last.message}${last.ledger_id ? ` Undo: ${last.ledger_id}.` : ""}`);
      }
      outcome = { ...last, ok: true, message: said.join(" ") };
      break;
    }
    default:
      return { ok: false, message: "This kind of change has no way back." };
  }

  if (outcome.ok) {
    await db
      .updateTable("core_ai_chat_writes")
      .set({ undone_at: new Date() })
      .where("id", "=", row.id)
      .execute();
  }
  return outcome;
}

export { fetchKinds };

async function enrichReceipt(db: Kysely<CoreAiDB>, api: WorkspaceApi, orgId: string | undefined, ledgerId: string | undefined, kind: string, id: string | null): Promise<void> {
  if (!ledgerId || !id) return;
  try {
    const after = await stateOf(api, orgId, kind, id);
    if (after) await db.updateTable("core_ai_chat_writes").set({ after: JSON.stringify(after) as unknown, after_hash: stateHash(after) }).where("id", "=", ledgerId).execute();
  } catch { /* The successful write's receipt remains available for review. */ }
}

export async function keepFiledReceipts(db: Kysely<CoreAiDB>, userId: string, offerId: string, line: number, filed: Array<{ item_id: string; name: string }>): Promise<NonNullable<WriteOutcome["parts"]>> {
  const parts: NonNullable<WriteOutcome["parts"]> = [];
  for (const [index, item] of filed.entries()) {
    const row = await db.insertInto("core_ai_chat_writes").values({ user_id: userId, tool: "action", entity_kind: "", entity_id: null,
      entity_label: item.name, before: null, payload: JSON.stringify({ via: "file_inbox", filed: [item] }) as unknown,
      auto_applied: false, prompt: null, turn_id: null, undone_at: null, undo_of: null,
      plan_offer_id: offerId, plan_line: line, plan_part: index + 1,
    }).onConflict((oc) => oc.columns(["plan_offer_id", "plan_line", "plan_part"]).where("plan_offer_id", "is not", null).doUpdateSet({ entity_label: item.name })).returning("id").executeTakeFirstOrThrow();
    parts.push({ summary: `Filed ${item.name}`, ledger_id: row.id, undoable: true, undo: { tool: "change_scan_item", args: { do: "send_back", id: item.item_id } } });
  }
  return parts;
}

export function undoApiWithBaseline(api: WorkspaceApi, expected: Record<string, unknown>): WorkspaceApi {
  return { ...api, request: (method, path, body, opts) => api.request(method, path, body,
    method === "PATCH" || method === "DELETE" ? { ...opts, editedFrom: method === "DELETE" ? expected : Object.fromEntries(Object.keys((body ?? {}) as object).map((key) => [key, expected[key] ?? null])) } : opts) };
}
