// Per-request AsyncLocalStorage. Lets deep helpers (especially
// activity.log()) auto-pull who-acted + how-authenticated from the
// current Express request without threading req through every
// signature.
//
// Set in a single middleware right after requireAuth; cleared
// automatically at the end of the async chain by ALS scoping.

import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import type { Because } from "@cobblr/platform-contract/story";
import type { AuthMethod } from "../db/schema.js";
import type { ActivityViaKind } from "@cobblr/platform-contract";

export interface RequestActor {
  userId: string;
  authMethod: AuthMethod;
  /** Set when authMethod === "api_token". */
  apiTokenId: string | null;
  onBehalf?: boolean;
  /** How a titled work's title reads for this person (their `title_pref`),
   *  so a served entity's title is composed once, in the kernel, for whoever
   *  is asking (served-title.ts, #3061). Absent for a token or an actor
   *  with no preference: the default format. */
  titlePref?: string | null;
  /** Where a link this request makes starts (link-origin.ts), for a deep
   *  helper with no request to hand: an invite Cobb makes through an action. */
  linkOrigin?: string;
  /** The assistant this request comes from, if any: its own door (an MCP
   *  client, the relay grant, Cobb's own calls) or, for the api calling
   *  itself, the door of the request that made the call. A person's own
   *  confirmation is only ever answered with this null (person-door.ts). */
  assistant?: "mcp" | "relay" | "code" | "assistant" | null;
  /** The person an operator is seeing this workspace as (auth/view-as.ts). */
  viewing?: { orgId: string; operatorId: string; personId: string };
  /** When the person's own session was signed in (seconds). Null for a token,
   *  an app's token, a chat grant or a borrowed view: none of those is the
   *  person having just proved it is them (secret-handoff.ts). */
  signedInAt?: number | null;
  /** Which way in this request came: a token, an app, a chat grant, an
   *  assistant, or the person's own screen. What one asks for, only it
   *  collects (secret-handoff.ts). */
  door?: string;
  /** A wall screen paired to one app (#10295). It acts for no person:
   *  `userId` is then the screen's own id and names nobody. */
  screen?: { id: string; name: string } | null;
}

const storage = new AsyncLocalStorage<RequestActor>();

const pressStorage = new AsyncLocalStorage<string>();
/** Run fn as the press of a button on one notification (notification-press.ts). */
export function runAsNoticePress<T>(notificationId: string, fn: () => T): T {
  return pressStorage.run(notificationId, fn);
}
/** The notification whose button is being pressed, or null for any other way an action runs. */
export function currentNoticePress(): string | null {
  return pressStorage.getStore() ?? null;
}

/** Run the given function within an actor context. Used by
 *  requireAuth to wrap the rest of the request chain so anything
 *  downstream can call currentActor() without threading req through. */
export function runWithActor<T>(actor: RequestActor, fn: () => T): T {
  return storage.run(actor, fn);
}

/** Returns the actor for the current request, or null if outside one
 *  (e.g. a wire firing on a timer, a boot-time backfill). */
export function currentActor(): RequestActor | null {
  return storage.getStore() ?? null;
}

/** The person acting now, or null when nobody is: outside a request, and on a
 *  wall screen, whose id is no account's. What is written down asks this. */
export function actingUserId(): string | null {
  const actor = storage.getStore();
  return actor && !actor.screen ? actor.userId : null;
}

/** Whose grants and role decide in this workspace. A change made while viewing
 *  as somebody carries the operator's name, and may do only what the person
 *  viewed may do. */
export function permissionsAre(orgId: string, userId: string): string {
  const v = storage.getStore()?.viewing;
  return v && v.orgId === orgId && v.operatorId === userId ? v.personId : userId;
}

// HOW a write is being made, beside who (#3833). A separate store from the
// actor because an automation runs with the originating actor when there is
// one and with none when a background event fired it, and in both cases the
// activity row must say an automation did it. activity.log() reads this.
export type ViaKind = ActivityViaKind;
export interface Via {
  kind: ViaKind;
  /** The automation's name for kind 'automation'; the label's title for
   *  kind 'label' (a scanned action label, #3897); the surface's name for
   *  kind 'surface' ("floor plan"). */
  label?: string | null;
}
const viaStorage = new AsyncLocalStorage<Via>();

/** Run fn with every activity row written inside it marked `via`. */
export function runVia<T>(via: Via, fn: () => T): T {
  return viaStorage.run(via, fn);
}

/** The via of the current async chain, or null for a plain hand edit. */
export function currentVia(): Via | null {
  return viaStorage.getStore() ?? null;
}

const reasonStorage = new AsyncLocalStorage<{ reason: Because; orgId?: string }>();

/** Carries a rule to the existing history write, without adding a second line. */
export function runBecause<T>(reason: Because, fn: () => T, orgId?: string): T {
  return reasonStorage.run({ reason, orgId: orgId ?? reasonStorage.getStore()?.orgId }, fn);
}

export function currentBecause(): Because | null {
  return reasonStorage.getStore()?.reason ?? null;
}

export function currentAutomaticOrg(): string | null {
  return reasonStorage.getStore()?.orgId ?? null;
}

// WHAT FOLLOWED ONE START (#10067). Whatever a person, a printer's reading or
// a schedule set off shares one id, on its history lines and its messages, so
// one line opens to the whole chain.
const chainStorage = new AsyncLocalStorage<string>();

/** Run fn as one chain; a stored chain id resumes work after a restart. */
export function runChain<T>(fn: () => T, chainId?: string): T {
  return chainId ? chainStorage.run(chainId, fn) : chainStorage.getStore() ? fn() : chainStorage.run(currentChainId() ?? randomUUID(), fn);
}

/** The chain something started on purpose with runChain, or null. */
export function startedChainId(): string | null {
  return chainStorage.getStore() ?? null;
}

/** The current chain: a started one, else one per request that writes. */
export function currentChainId(): string | null {
  const started = chainStorage.getStore();
  if (started) return started;
  const scope = scopeStorage.getStore();
  if (!scope || !scope.method || scope.method === "GET") return null;
  return (scope.chainId ??= randomUUID());
}

// ONE REQUEST, ITS OWN META QUERIES (#4876). A lookup made per record on a
// list or batch path took the whole meta pool: resolveKind's registry read and
// getFieldReadScopes' per-workspace overrides ran once per row, 333 callers
// queued on 80 clients in CI. Two things live here so that class stays fixed:
//   memo     a per-request cache: the same question asked for every row of
//            one response is asked of the database once (perRequest below),
//            and the next request asks again, so an admin's edit still takes
//            effect at once;
//   meta     the meta statements this request ran, counted, so a test can
//            assert a bound ("listing 300 records uses a bounded number of
//            meta checkouts") and a regression fails there by name.
export interface RequestScope {
  workspaceId?: string;
  unreadableFields?: ReadonlySet<string>;
  memo: Map<string, Promise<unknown>>;
  meta: Map<string, number>;
  /** The workspace statements this request ran, counted like `meta`: the
   *  dashboard named 100 records one statement at a time, 1,968 statements a
   *  request on staging (#9021), and nothing counted them. */
  workspace?: Map<string, number>;
  /** Set by a handler that only READS (the activity feed): reads wrapped in
   *  perReadRequest are then asked once per request instead of once per row. */
  readOnly?: boolean;
  /** "GET /orgs/:slug/records (a-test-file.test.ts)": which request, and in CI
   *  which test file sent it, so a pool's holders and waiters name the burst
   *  that starved it, not only the query each one ran. */
  label?: string;
  /** Test-only cold measurement: TTL caches belong to this request. */
  coldTtlCaches?: boolean;
  /** Set once the response is sent: work still running in this scope is
   *  background now (the compute ledger counts it so, #7716). */
  answered?: boolean;
  /** The chain id of a writing request, made on first use. */
  chainId?: string;
  /** The request's method: a read made of other reads shares its memo with
   *  them (selfFetch), a write never does. */
  method?: string;
  /** Record ids the request names, where a workspace keeps some from outside
   *  models (platform/record-access.ts). */
  named?: Set<string>;
}
const scopeStorage = new AsyncLocalStorage<RequestScope>();

/** A request as a pool's holders name it: the route with its ids and the
 *  workspace slug collapsed (so forty calls of one route count as one), and
 *  the test file that sent it when one says so (the api tests' setup does). */
export function requestLabel(method: string, path: string, testFile?: string | null): string {
  const route = path
    .replace(/^\/orgs\/[^/]+/, "/orgs/:slug")
    .replace(/\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?=\/|$)/gi, "/:id")
    .replace(/\/\d+(?=\/|$)/g, "/:n")
    .slice(0, 120);
  const file = testFile && /^[\w.-]{1,120}$/.test(testFile) ? ` (${testFile})` : "";
  return `${method} ${route}${file}`;
}

/** Run fn as one request: its own memo and its own meta statement count. */
export function runRequestScope<T>(fn: () => T, scope?: RequestScope): T {
  const carried = countsStorage.getStore();
  return scopeStorage.run(scope ?? { memo: carried?.memo ?? new Map(), meta: carried?.meta ?? new Map(), workspace: carried?.workspace ?? new Map() }, fn);
}

/** Detached housekeeping must not retain a response's memo or change its
 * measured cost depending on when it finishes. Actor and via stay intact. */
export function runOutsideRequestScope<T>(fn: () => T): T {
  return scopeStorage.exit(fn);
}

/** The current request's scope, or null outside one (a timer, a boot pass). */
export function currentRequestScope(): RequestScope | null {
  return scopeStorage.getStore() ?? null;
}

/** `load()` once per request for `key`; outside a request, every time. A
 *  failure is not kept: the next asker tries again. */
export function perRequest<T>(key: string, load: () => Promise<T>): Promise<T> {
  const scope = scopeStorage.getStore();
  if (!scope) return load();
  const hit = scope.memo.get(key) as Promise<T> | undefined;
  if (hit) return hit;
  const p = load();
  scope.memo.set(key, p);
  p.catch(() => scope.memo.delete(key));
  return p;
}

/** Forget what this request remembered under the keys `match` picks: a write
 *  that changes what a memo answers (a field defined, a collection made)
 *  calls it, so the same request never reads its own change as it was. A
 *  no-op outside a request. */
export function forgetPerRequest(match: (key: string) => boolean): void {
  const scope = scopeStorage.getStore();
  if (!scope) return;
  for (const key of [...scope.memo.keys()]) if (match(key)) scope.memo.delete(key);
}

/** Say this request only reads: from here, perReadRequest answers a repeated
 *  question from memory. A no-op outside a request. Never call it from a handler
 *  that writes the rows perReadRequest covers (instances, overrides), or the
 *  rest of that request would read what it had just changed as it was. */
export function markRequestReadOnly(): void {
  const scope = scopeStorage.getStore();
  if (scope) scope.readOnly = true;
}

/** Run fn, a judgement that only reads, in a memo of its own marked
 *  read-only: a question it asks once per kind is asked once, and nothing it
 *  remembers outlives it, so the request around it (which may write) never
 *  reads a remembered answer. Its statements still count to the request. */
export function readingOnly<T>(fn: () => Promise<T>): Promise<T> {
  const parent = scopeStorage.getStore();
  return scopeStorage.run({ memo: new Map(), meta: parent?.meta ?? new Map(), workspace: parent?.workspace, readOnly: true, label: parent?.label, coldTtlCaches: parent?.coldTtlCaches }, fn);
}

/** `perRequest`, but only in a request that said it only reads. Otherwise the
 *  question is asked every time, as before: a kernel read that many places make,
 *  and some of them after writing what it reads (a provision, an override), must
 *  not start answering from memory for writers. The activity feed asked for an
 *  instance and an override once per row (180 statements for 100 rows, main red
 *  on run 37212): in a read-only request it asks once. */
export function perReadRequest<T>(key: string, load: () => Promise<T>): Promise<T> {
  // A GET is a read too: the dashboard's per-collection reads, sharing its
  // memo (#9024), asked for each collection's instance row again and again.
  const scope = scopeStorage.getStore();
  return scope?.readOnly || scope?.method === "GET" ? perRequest(key, load) : load();
}

/** The counts a request made through the api's own routes adds to: selfFetch
 *  runs the inner request inside this, so a page composed of other reads (the
 *  dashboard) is counted whole. */
type Carried = { meta: Map<string, number>; workspace: Map<string, number>; memo?: Map<string, Promise<unknown>> };
const countsStorage = new AsyncLocalStorage<Carried>();

/** Run fn (an inner request's start) counting into the current request's statements. */
export function countingInto<T>(counts: Carried | null, fn: () => T): T {
  return counts ? countsStorage.run(counts, fn) : fn();
}

/** The current request's counts, for selfFetch to carry, or null outside a
 *  request. A read asking a read (`innerMethod` GET from a GET) carries its
 *  memo too: the dashboard's ninety reads each resolved the caller, the
 *  workspace and the same field definitions again on meta, about 5,000
 *  statements a page (#9024). A write, or a read inside a write, asks afresh. */
export function currentCounts(innerMethod = "GET"): Carried | null {
  const scope = scopeStorage.getStore();
  if (!scope) return null;
  scope.workspace ??= new Map();
  const shares = scope.method === "GET" && innerMethod.toUpperCase() === "GET" && !scope.answered;
  return { meta: scope.meta, workspace: scope.workspace, ...(shares ? { memo: scope.memo } : {}) };
}

/** Note one workspace statement for the current request (client-error-guard). */
export function noteWorkspaceStatement(text: string): void {
  const scope = scopeStorage.getStore();
  if (!scope) return;
  const key = text.replace(/\s+/g, " ").trim().slice(0, 160);
  scope.workspace ??= new Map();
  scope.workspace.set(key, (scope.workspace.get(key) ?? 0) + 1);
}

/** Note one meta statement for the current request (client-error-guard). */
export function noteMetaStatement(text: string): void {
  const scope = scopeStorage.getStore();
  if (!scope) return;
  const key = text.replace(/\s+/g, " ").trim().slice(0, 160);
  scope.meta.set(key, (scope.meta.get(key) ?? 0) + 1);
}

// WHAT A RUN WROTE (#7140). An undo the platform issued is spent by running it,
// and a run that failed before it changed anything must leave it unspent, or
// a member's retry of their own Undo is refused for a grant they never used.
// Whether it changed anything is read from the database, not from the error:
// every statement passes the pool guard (client-error-guard.ts), which notes a
// committed write against the watch of the flow that sent it. A transaction
// rolled back writes nothing; a statement that is not a plain read counts.
export interface WriteWatch {
  wrote: boolean;
}
const writeWatchStorage = new AsyncLocalStorage<WriteWatch>();

/** Run fn with `watch.wrote` set if anything it does commits a write. */
export function watchingWrites<T>(watch: WriteWatch, fn: () => T): T {
  return writeWatchStorage.run(watch, fn);
}

/** The pool guard's note that the current flow committed a write. */
export function noteCommittedWrite(): void {
  const watch = writeWatchStorage.getStore();
  if (watch) watch.wrote = true;
}

const workspaceStorage = new AsyncLocalStorage<{ orgId: string; fieldReads: Map<string, Promise<ReadonlySet<string>>> }>();
export function runForWorkspace<T>(orgId: string, fn: () => T): T {
  return workspaceStorage.getStore()?.orgId === orgId ? fn() : workspaceStorage.run({ orgId, fieldReads: new Map() }, fn);
}
export function currentWorkspace(): string | undefined { return workspaceStorage.getStore()?.orgId ?? currentRequestScope()?.workspaceId; }
export function workspaceFieldRead(key: string, load: () => Promise<ReadonlySet<string>>): Promise<ReadonlySet<string>> {
  const cache = workspaceStorage.getStore()?.fieldReads;
  if (!cache) return load();
  const found = cache.get(key);
  if (found) return found;
  const reading = load();
  cache.set(key, reading);
  return reading;
}
