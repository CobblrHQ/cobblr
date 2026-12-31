// A paired screen: a wall tablet that shows ONE app and nothing else (#10295).
//
// Nobody signs in on it. The tablet shows a code, the workspace's owner
// approves it from their own phone, and the tablet keeps a token with the
// scope `app-screen:<app>`. That token is the screen's own: it acts for no
// person, reads only what that one app reads, and changes nothing until the
// owner ticks named actions for named machines (#10302) or lets it answer the
// room's questions (#10300).
//
// Here: the scope's grammar, what a screen may address, and the two
// registries that let the kernel ask a module without importing it: what an
// app reads (core-apps), and which machine an action would act on (digifab).

import { appSourceReads } from "@cobblr/platform-contract/app-sources";
import type { RoomAnswerEffect, RoomQuestionUrgency } from "@cobblr/platform-contract/room-question";

const APP_SLUG = "[a-z0-9-]{1,80}";
const APP_SCREEN_SCOPE = new RegExp(`^app-screen:(${APP_SLUG})$`);

export function appScreenScope(appSlug: string): string {
  return `app-screen:${appSlug}`;
}

export function appScreenSlugOfScope(scope: string): string | null {
  return APP_SCREEN_SCOPE.exec(scope)?.[1] ?? null;
}

export function isAppScreenScope(scope: string): boolean {
  return APP_SCREEN_SCOPE.test(scope);
}

/** The address a pairing request carries for an app. A station's address has
 *  no colon, so neither can be taken for the other. */
export function appScreenAddress(appSlug: string): string | null {
  return new RegExp(`^${APP_SLUG}$`).test(appSlug) ? `app:${appSlug}` : null;
}

export function appSlugOfScreenAddress(address: string): string | null {
  const m = new RegExp(`^app:(${APP_SLUG})$`).exec(address);
  return m ? m[1]! : null;
}

// ── What an app reads ──────────────────────────────────────────────────────

/** What one app reads, worked out from its definition by the module that owns
 *  it. A screen showing the app reaches these and no other data. */
export interface AppScreenReads {
  /** Saved views it shows, by id. */
  views: readonly string[];
  /** Record kinds it opens, and the kinds of the views it shows. */
  kinds: readonly string[];
  /** Declared sources (`module:id`), as app-sources.ts names them. */
  sources: readonly string[];
  /** Its code looks views up by name, so it may read the list of them. */
  viewList: boolean;
  /** Its code reads what kinds of record there are. */
  kindList: boolean;
  /** Its code reads the room's open questions. */
  questions: boolean;
}

/** An app as a screen needs to know it. */
export interface AppForScreen {
  slug: string;
  name: string;
  reads: AppScreenReads;
  /** What it reads without its custom code: all a screen reaches while that
   *  code waits for the owner. */
  blockReads: AppScreenReads;
  /** Changes when the app's code or its action buttons change. */
  signature: string;
  /** It carries code that waits for the owner (#9920). */
  codeHeld: boolean;
}

export type AppScreenReader = (orgId: string, appSlug: string) => Promise<AppForScreen | null>;

// On globalThis so the api and a module that each load this file share them.
const READER_KEY = Symbol.for("cobblr.app-screen-reader");
type ReaderHolder = { [READER_KEY]?: AppScreenReader };

/** Called once by core-apps when it loads. */
export function registerAppScreenReader(reader: AppScreenReader): void {
  (globalThis as ReaderHolder)[READER_KEY] = reader;
}

/** The app, or null when there is no such app or nothing here knows apps. */
export async function readAppForScreen(orgId: string, appSlug: string): Promise<AppForScreen | null> {
  const reader = (globalThis as ReaderHolder)[READER_KEY];
  return reader ? reader(orgId, appSlug) : null;
}

/** Does the app's custom code run on a screen allowed at `allowedSignature`?
 *  The owner's approval covers held code as it stood then, and no later one. */
export function codeRunsOnScreen(app: Pick<AppForScreen, "codeHeld" | "signature">, allowedSignature: string): boolean {
  return !app.codeHeld || app.signature === allowedSignature;
}

/** What the screen reaches now: code that waits widens nothing. */
export function readsOnScreen(app: AppForScreen, allowedSignature: string): AppScreenReads {
  return codeRunsOnScreen(app, allowedSignature) ? app.reads : app.blockReads;
}

const UUID = "[0-9a-fA-F-]{36}";

/** The writes a screen may address at all. Whether one is let through is the
 *  route's: a press needs the owner's tick, an answer the owner's word. */
const SCREEN_WRITES: ReadonlyArray<readonly [string, RegExp]> = [
  ["POST", /^\/app-screens\/me\/(stream-ticket|frame-docs)$/],
  ["POST", /^\/app-screens\/me\/confirmations$/],
  ["POST", new RegExp(`^/app-screens/me/questions/${UUID}/answer$`)],
  ["POST", /^\/actions\/invoke$/],
];

function decoded(segment: string): string | null {
  try {
    return decodeURIComponent(segment);
  } catch {
    return null;
  }
}

/** May the screen showing `app` make this request? `rel` is the path inside
 *  the workspace, without its query. Everything not named here is refused. */
export function appScreenMay(
  app: { slug: string; reads: AppScreenReads },
  method: string,
  rel: string,
  sources: ReadonlyArray<{ source: string; path: string }>,
): boolean {
  if (rel.includes("..") || rel.includes("//")) return false;
  if (/^\/app-screens\/me\/questions(\/|$)/.test(rel) && !app.reads.questions) return false;
  if (method !== "GET") return SCREEN_WRITES.some(([m, re]) => m === method && re.test(rel));
  if (rel === "/app-screens/me" || rel === "/app-screens/me/questions") return true;
  if (rel === `/modules/core-apps/apps/${app.slug}`) return true;
  if (new RegExp(`^/modules/core-apps/apps/${app.slug}/data/[a-z0-9_-]+$`).test(rel)) return true;
  if (rel === "/modules/core-apps/sources" || rel === "/me/capabilities") return true;
  if (rel === "/modules/core-views/views") return app.reads.viewList;
  const view = /^\/modules\/core-views\/views\/([^/]+)(?:\/data)?$/.exec(rel);
  if (view) return app.reads.views.includes(decoded(view[1]!) ?? "");
  if (rel === "/entity-kinds") return app.reads.kindList;
  const record = /^\/entities\/([^/]+)\/([^/]+)$/.exec(rel);
  if (record) return record[2] !== "export.csv" && app.reads.kinds.includes(decoded(record[1]!) ?? "");
  // A picture: withTenant asks further that it belongs to a record of a kind the app reads.
  if (APP_SCREEN_PICTURE.test(rel)) return true;
  return appSourceReads(sources.filter((s) => app.reads.sources.includes(s.source)), rel);
}

/** The one file address a screen reads: a record's picture. */
export const APP_SCREEN_PICTURE = new RegExp(`^/modules/core-files/files/(${UUID})/raw$`);

// ── What the owner lets a screen do ────────────────────────────────────────

export interface ScreenMachine {
  /** The owning module's stable id for it. */
  id: string;
  /** Empty from `read` and `ofRecord` when the module has no name to hand: the
   *  person is then shown the name the owner ticked, never the bare id. */
  name: string;
}

/** One press as the module that owns the machine reads it: which machine it
 *  would act on, the arguments that say exactly that and nothing it did not
 *  check, and what will happen in sentences a person confirms. */
export interface ScreenPress {
  machine: ScreenMachine;
  args: Record<string, unknown>;
  says: string[];
}

export interface ScreenPressTarget {
  entity: { kind: string; id: string } | null;
  args: Record<string, unknown>;
}

/** The machines a module lets an owner put within a wall screen's reach. */
export interface ScreenMachines {
  /** The actions that act on one of them. No other action can be ticked. */
  actions: readonly string[];
  list(orgId: string): Promise<ScreenMachine[]>;
  /** Which machine this press is for, or why it cannot be pressed from a
   *  screen. An argument the module does not name back is not passed on. */
  read(orgId: string, actionId: string, target: ScreenPressTarget): Promise<ScreenPress | { refused: string }>;
  /** Which of `actions` cover an answer that heats or starts the machine: a
   *  tick on any of them, for that machine, lets a screen give it (#10300). */
  answers: { heat: readonly string[]; start: readonly string[] };
  /** The machine a record stands for, when it stands for one of these. */
  ofRecord(orgId: string, record: { kind: string; id: string }): Promise<ScreenMachine | null>;
}

const MACHINES_KEY = Symbol.for("cobblr.app-screen-machines");
type MachinesHolder = { [MACHINES_KEY]?: Map<string, ScreenMachines> };

/** Called once by a module that owns machines when it loads. */
export function registerScreenMachines(module: string, machines: ScreenMachines): void {
  ((globalThis as MachinesHolder)[MACHINES_KEY] ??= new Map()).set(module, machines);
}

export function screenMachines(): Array<{ module: string; machines: ScreenMachines }> {
  return [...((globalThis as MachinesHolder)[MACHINES_KEY] ?? new Map<string, ScreenMachines>())].map(([module, machines]) => ({ module, machines }));
}

export interface ScreenActionGrant {
  action_id: string;
  machines: ScreenMachine[];
}

/** What the owner ticked. Empty is look only, and is how a screen starts. */
export interface AppScreenGrant {
  actions: ScreenActionGrant[];
  /** It may answer the room's questions whose answer only says something. */
  answer: boolean;
}

export const LOOK_ONLY: AppScreenGrant = { actions: [], answer: false };

/** A stored grant, read carefully: anything that is not one is look only. */
export function readGrant(raw: unknown): AppScreenGrant {
  const g = (raw ?? {}) as { actions?: unknown; answer?: unknown };
  const actions = (Array.isArray(g.actions) ? g.actions : []).flatMap((a): ScreenActionGrant[] => {
    const x = (a ?? {}) as { action_id?: unknown; machines?: unknown };
    const machines = (Array.isArray(x.machines) ? x.machines : []).flatMap((m): ScreenMachine[] => {
      const y = (m ?? {}) as { id?: unknown; name?: unknown };
      return typeof y.id === "string" && y.id ? [{ id: y.id, name: typeof y.name === "string" ? y.name : y.id }] : [];
    });
    return typeof x.action_id === "string" && x.action_id && machines.length ? [{ action_id: x.action_id, machines }] : [];
  });
  return { actions, answer: g.answer === true };
}

/** One action the owner may tick, and the machines it can be ticked for. */
export interface ScreenActionChoice {
  action_id: string;
  label: string;
  /** It only brings a machine toward stopped: one tap, no question. */
  stops: boolean;
  machines: ScreenMachine[];
}

/** How long a yes is good for. The Player counts it from when it asked: a
 *  wall tablet's own clock is often wrong. */
export const SCREEN_CONFIRMATION_MS = 90_000;

/** What the Player shows before a press, in the server's own words. */
export interface ScreenConfirmation {
  /** Good for this press alone, once, until `expires_at`. */
  key: string;
  action: string;
  machine: string;
  says: string[];
  expires_at: string;
}

/** An open question of the room, as an app reads it (#10300). */
export interface AppQuestion {
  id: string;
  /** The record it is about, a machine as a rule. */
  machine: { kind: string; id: string; name: string } | null;
  sentence: string;
  detail: string | null;
  /** A path for cobblr.image(), or null. */
  picture: string | null;
  answers: Array<{
    id: string;
    label: string;
    /** "#rrggbb", or null. */
    colour: string | null;
    effect: RoomAnswerEffect;
    /** The owner lets this screen give it. */
    allowed: boolean;
  }>;
  urgency: RoomQuestionUrgency;
  asked_at: string;
  valid_until: string;
}

/** A screen as the owner sees it in the list. */
export interface AppScreenRow {
  id: string;
  name: string;
  app_slug: string;
  app_name: string | null;
  approved_by: string;
  created_at: string;
  last_seen_at: string | null;
  grant: AppScreenGrant;
  /** The app changed since the owner allowed it: its actions wait for them. */
  held: boolean;
  /** Its custom code waits for them too, and does not run on this screen. */
  code_waits: boolean;
  /** The app as this list saw it. Sent back with a permission, so the owner
   *  never allows an app that changed under them. */
  signature: string | null;
}

/** What the screen itself is told. */
export interface AppScreenSelf {
  id: string;
  name: string;
  app_slug: string;
  grant: AppScreenGrant;
  held: boolean;
}

/** The screen a request came from, as requireAuth found it, or null for a
 *  person, a station or anything else. A module reads it off the request. */
export interface RequestScreen {
  id: string;
  name: string;
  app_slug: string;
  /** The owner who approved it: the screen stops when they stop owning. */
  approved_by: string;
  grant: AppScreenGrant;
  /** The app's signature now. */
  signature: string;
  /** The app changed since the owner allowed it: its actions wait for them. */
  held: boolean;
  /** Its custom code runs here, the owner's approval covering it. */
  code_runs: boolean;
}

export function screenOf(req: unknown): RequestScreen | null {
  return (req as { session?: { app_screen?: RequestScreen | null } } | null)?.session?.app_screen ?? null;
}
