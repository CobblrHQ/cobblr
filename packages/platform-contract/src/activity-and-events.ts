import type { Kysely, Transaction } from "kysely";
import type { Because, ExplainedLine, StorySource } from "./story.js";
import type { Disposition } from "@cobblr/platform-contract/disposition";
import type { EntityRef } from "@cobblr/platform-contract/placement";

// ──────────────────────── Platform runtime ────────────────────────
//
// Modules don't import from the api workspace directly — that'd
// couple them to the platform implementation. Instead, the api
// registers an implementation of the Platform interface at boot
// via setPlatform(), and modules read it via platform().
//
// Surface starts small (activity + events). It will grow as
// connectors hit real needs.

export interface ActivityRef {
  /** Module name, or `null` for platform-level events. */
  module: string | null;
  entityType: string;
  entityId: string;
}

export interface ActivityLogParams {
  orgId: string;
  userId: string | null;
  action: string;
  ref: ActivityRef;
  diff?: unknown;
  /** The record as it was before this write. Given with a patch `diff`, the
   *  log works out what really changed, old → new, custom fields included
   *  (`changes`, activity-changes.ts). Every `*_updated` write passes it
   *  (lint:history-knows-what-changed). */
  before?: unknown;
  /** HOW the write was made, when the caller knows better than the request
   *  context: a sync names itself ("automation", "<connection> sync"), so a
   *  record it creates is not a row with no actor (#3836). */
  via?: { kind: ActivityViaKind; label?: string | null } | null;
  /** Why an automatic act happened; `explain` is the way to say it. */
  because?: Because;
}

/** HOW a write was made, beside who made it. The one list: the api's request
 *  context and every module read it from here. `surface` is a place in the
 *  app that is not a record's own page (a floor plan, a shelf drawing), its
 *  label the words the activity shows ("via floor plan"). */
/** `share`: a friend's edit, made in a share space and applied here (its
 *  label is their name). */
export type ActivityViaKind = "mcp" | "assistant" | "automation" | "label" | "surface" | "share" | "sync";

export class RecordRestoreRefused extends Error {
  status: number;
  constructor(message: string, status = 409) { super(message); this.status = status; }
}

export interface DeletionSnapshot {
  image: Record<string, unknown>;
  related?: unknown;
}

export interface DeletionParticipant {
  snapshotAfter?(orgId: string, ref: EntityRef, snapshot?: DeletionSnapshot): Promise<unknown>;
  snapshot(orgId: string, ref: EntityRef, snapshot?: DeletionSnapshot): Promise<unknown>;
  restore(orgId: string, ref: EntityRef, image: unknown, after?: unknown): Promise<void>;
  purge?(orgId: string, ref: EntityRef, image: unknown): Promise<void>;
  /** The rows Cobblr made on its own with the record (by `intake.until`,
   *  for the token asking), by table,
   *  and the pictures it was made with. They go along when an assistant takes
   *  the record back; a row left out counts as somebody using the record. A row
   *  with no id of its own is named by the record id it is keyed on. */
    broughtWith?(orgId: string, ref: EntityRef, intake: { until: Date; tokenId: string | null }): Promise<{ rows: Array<{ table: string; ids: string[] }>; files: string[] }>;
  /** Take those away too, once the record itself has been taken back. */
  takeBack?(orgId: string, ref: EntityRef): Promise<void>;
}

export interface DeletedRecordImage {
  id: string;
  image: Record<string, unknown>;
  details: unknown;
  /** What the delete took with the record, as the copy kept it. */
  related?: unknown;
  deletedBy: string | null;
  deletedAt: Date;
}

export interface PlatformDeletedRecords {
  exclusive<T>(orgId: string, kind: string, id: string, work: () => Promise<T>): Promise<T>;
  capture<T>(orgId: string, kind: string, id: string, work: () => Promise<T>): Promise<T>;
  keep(orgId: string, kind: string, id: string, image: Record<string, unknown>, details?: unknown, deletedBy?: string | null, deletedAt?: Date): Promise<string>;
  get(orgId: string, kind: string, id: string): Promise<DeletedRecordImage | null>;
  retainedIds(orgId: string, kind: string, ids: readonly string[]): Promise<string[]>;
  forget(orgId: string, kind: string, id: string): Promise<void>;
  restore(orgId: string, kind: string, id: string, deletionId?: string): Promise<boolean>;
  registerParticipant(name: string, participant: DeletionParticipant): void;
  registerLifecycle(kind: string, lifecycle: { restore(orgId: string, id: string): Promise<void>; purge(orgId: string, id: string): Promise<boolean> }): void;
}

/** The one door for a thing that is no longer the person's (sold, given away,
 *  gone) and the way back. A module reaches it here so its batches land the
 *  same way the record's own Mark gone does. */
export interface PlatformDispositions {
  /** All or nothing: refuses before writing when the kind cannot retire or a
   *  record is missing. `quiet` leaves out the per-record activity line, for a
   *  caller that writes one line for the whole batch. */
  markGone(
    orgId: string,
    userId: string | null,
    kind: string,
    ids: readonly string[],
    details: { how: Disposition; on?: string | null; price?: number | null; to?: string | null; note?: string | null },
    opts?: { quiet?: boolean },
  ): Promise<{ ok: true; done: Array<{ id: string; title: string }> } | { ok: false; error: string }>;
  bringBack(
    orgId: string,
    userId: string | null,
    kind: string,
    ids: readonly string[],
    opts?: { quiet?: boolean },
  ): Promise<{ ok: true; done: Array<{ id: string; title: string }> } | { ok: false; error: string }>;
}

export interface HistoryWriter {
  runDeletion?<T>(orgId: string, id: string, remove: () => Promise<T>): Promise<T>;
  /** The owning module's row table, for predicates applied before paging. */
  table?: string;
  snapshotDeletion?(orgId: string, id: string): Promise<DeletionSnapshot | null>;
  restoreDeletion?(orgId: string, snapshot: DeletionSnapshot): Promise<void>;
  snapshot(orgId: string, id: string): Promise<Record<string, unknown> | null>;
  restore(orgId: string, image: Record<string, unknown>): Promise<void>;
}

export interface PlatformActivity {
  registerHistoryWriter(kind: string, writer: HistoryWriter): void;
  log(p: ActivityLogParams): Promise<void>;
  /** An automatic act, or a decision not to act, on a record's History with
   *  why (#10067). The same decision about the same subject is counted on its
   *  line, never written again. Resolves after queue admission without
   *  waiting for storage; failed writes are logged. */
  explain(p: ExplainedLine, persist?: (line: ExplainedLine) => Promise<void>): Promise<void>;
  /** Run fn as one chain: its lines and messages open together. */
  chain<T>(fn: () => T, chainId?: string): T;
  /** Carries this rule to existing record history writes in the same chain. */
  decision<T>(rule: string, fn: () => T, orgId?: string): T;
  context(): { orgId: string | null; chainId: string | null; reason: Because | null };
  /** What a module knows about a record that is not in the log (#10067). */
  registerStorySource(source: StorySource): void;
  /** A change and its History line, committed together (#9035): `work`
   *  writes with `trx` and logs with `log`. The line is kept in the
   *  workspace's database inside the same transaction and reaches History
   *  right after it commits, so a process dying between the change and its
   *  line can no longer lose the line. `db` is the workspace's database, never
   *  a transaction. A module logs a change this way, not with a bare `log`
   *  (lint:capabilities, activity:a-change-and-its-history-line-commit-together). */
  transaction<DB, T>(orgId: string, db: Kysely<DB>, work: (trx: Transaction<DB>, log: (p: ActivityLogParams) => Promise<void>) => Promise<T>): Promise<T>;
  /** The rows of one bulk write (an import), one INSERT per chunk: each
   *  record's History gets its line, and the feeds show only the write's own
   *  summary entry, which the caller logs as usual (#5963). */
  logMany(p: { orgId: string; userId?: string | null; rows: ReadonlyArray<{ action: string; ref: ActivityLogParams["ref"]; diff?: Record<string, unknown> }> }): Promise<void>;
  /** The name each record of a kind was CREATED with, from its creation entry
   *  in the log, for the records whose creation name matches `pattern` (a
   *  case-insensitive regex). For a heal that needs to know what a record
   *  first said, since a heal's own rewrite is not an entry (#6303). A record
   *  whose entry is gone (retention) is not in the answer. */
  createdNamesMatching(orgId: string, p: { module: string; entityType: string; pattern: string; limit?: number }): Promise<Array<{ entityId: string; name: string }>>;
  /** The fields a person has emptied on these records, by record: a value was
   *  there and the edit left none. For a filler that must leave a field alone
   *  once somebody cleared it. Changes the platform made on its own do not
   *  count, and a record nobody emptied a field of is not in the answer. */
  fieldsPeopleEmptied(orgId: string, p: { module: string; entityType: string; ids: readonly string[] }): Promise<Map<string, Set<string>>>;
  /** The newest entry of `action` on one record, or null for none: where a
   *  run that logs its own line when it is done ends. */
  entryOf(orgId: string, p: { entityId: string; action: string }): Promise<number | null>;
  /** What someone else changed on these records after entry `after`, as the
   *  sentence an Undo refuses with, or null when nobody did. The same rule an
   *  issued Undo is judged by (#7924): the platform's own changes and the
   *  person's own later changes do not count. */
  changeSince(orgId: string, p: { ids: readonly string[]; after: number; userId: string | null }): Promise<string | null>;
  /** The newest entry on these records, or null for none: what an Undo
   *  remembers when its change lands, so a later entry (anyone's, with
   *  changeSince's userId null) is known as a change since (#9420). */
  newestChangeOn(orgId: string, ids: readonly string[]): Promise<number | null>;
}

export type EventHandler = (payload: unknown, delivery?: EventDelivery) => void | Promise<void>;

/** A subscriber's prerequisite for automations is not ready. Independent
 * subscribers still run; the producer queue bounds and reports the hold. */
export class EventPrerequisitePending extends Error {}

export interface EventDelivery {
  /** The actor saved before a producer returns, retained on recovery. */
  actor?: import("./module-actions.js").ActionInvokeActor;
  /** The automations running when the event was saved, for the platform's loop guard. */
  automation?: unknown;
  /** Platform receipt admitted by the producer transaction. */
  receiptId?: string | null;
  /** When the producer committed this event, before any replay. */
  occurredAt?: string;
  /** Stable operation identity; consumers that move stock deduplicate it. */
  id: string;
  completed: readonly string[];
  acknowledge(key: string): Promise<void>;
  /** Producer queues isolate subscriber failures and preserve each receiver's order. */
  blocked?: readonly string[];
  deferred?(key: string): void;
  failed?(key: string, message: string, receiver?: string): Promise<void>;
  /** A recipient refused for good: its action answered `final: true`, so the
   *  same call cannot succeed until a person acts (the record it names is
   *  gone). Set, the delivery is told here and goes on to the next recipient,
   *  so the caller can hand the question to a person instead of retrying it
   *  forever (#7407). Unset, a final refusal fails the delivery like any
   *  other. */
  refused?(key: string, message: string): Promise<void>;
  /** Action ids whose recipients the emitter cannot do without (purchases:
   *  the stock write). They run first, and only they fail the delivery when
   *  they decline. Any other automation answering "nothing to do" is
   *  acknowledged: it must not hold the emitter's work open for ever. */
  required?: readonly string[];
}

export interface PlatformEvents {
  /** Save a producer event on its business transaction, in record order. */
  keep(transaction: unknown, record: string, name: string, payload: Record<string, unknown>): Promise<void>;
  /** Deliver the supplied records after commit; omitting records is sweep discovery. */
  flush(orgId: string, connection: unknown, records?: readonly string[]): Promise<void>;
  /** Admit an event on the same transaction as its business write. The platform
   *  snapshots enabled automations; no matching automation writes nothing.
   *  Pass the returned delivery to emit AFTER commit for inline delivery. A
   *  restart after commit is recovered even if emit was never reached.
   *  Optional only for older embedders and test doubles. */
  stage?(transaction: unknown, eventName: string, payload: unknown, delivery?: EventDelivery): Promise<EventDelivery | undefined>;
  /** Emit an event. Enabled automations are recorded before dispatch; admission
   *  failures reject only for callers with an upstream delivery. Ordinary emits
   *  log admission failures and still run subscribers and automations. A workspace sweep
   *  finishes interrupted deliveries; ambiguous unkeyed actions need a person's
   *  Retry or Dismiss. No receipt is written without enabled automations, or for
   *  live sensor samples. Producers still commit their own outbox alongside a
   *  business write when they need to survive a stop before calling emit.
   *  By default, returns a Promise that resolves once every direct
   *  subscriber registered via on() has run, in order, and then any
   *  wires (user-configured entity_action_bindings) for the event have
   *  finished firing. A caller can:
   *    • `await emit(...)` — read-after-write for subscribers AND
   *      wires; the response goes out after both have applied. Do this
   *      when anything after you depends on what a handler does: a
   *      ledger row an undo will void, a count a page will refetch.
   *    • `emit(...)` (no await) — fire-and-forget; both still run, the
   *      caller just doesn't wait. For notifications only.
   *  Normally failures are logged, and so are those of a delivery from
   *  stage() that names no required action: the platform retries it. With a
   *  caller's own durable delivery without a failed callback, failures reject,
   *  completed recipients are skipped and successes are acknowledged. The
   *  caller persists the delivery with its business change and retries it;
   *  recipients must tolerate replay after a commit before acknowledgement.
   *  A producer delivery with failed instead awaits one attempt: failed and
   *  deferred receivers remain due without refusing the saved business write.
   *  EventPrerequisitePending holds dependent automations while other subscribers
   *  continue; exhaustion is reported without running the held automation. */
  emit(eventName: string, payload: unknown, delivery?: EventDelivery): Promise<void>;
  /** Subscribe a handler to an event. The module name is captured
   *  for diagnostics — failures get logged with which module's
   *  handler threw. Handlers run inline when the event is emitted, so
   *  an awaiting emitter sees their effect; a handler whose work is slow
   *  (a network call, a render) schedules that work itself with
   *  setImmediate and returns, so the emitter is not made to wait. */
  on(eventName: string, module: string, handler: EventHandler, why?: string): void;
}
