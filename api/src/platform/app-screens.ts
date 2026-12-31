// A wall screen paired to one app (#10295).
//
// The pairing is the scan station's (screen-pairing.ts): the screen shows a
// code, the workspace's owner approves it on their own phone, and the next
// poll claims a token, once. What differs is what the token is. A station's
// acts as the person who approved it; a screen's acts for nobody. It carries
// the scope `app-screen:<app>`, and every request it makes is held to what
// that one app reads (appScreenMay), worked out again each time from the app
// as it stands. It looks only, until its owner ticks more.
//
// The screen lives as long as its owner owns the workspace. Removing it
// revokes the token and closes the stream it holds open.

import { APP_SCREEN_PICTURE, LOOK_ONLY, appScreenAddress, appScreenMay, appScreenScope, appSlugOfScreenAddress, codeRunsOnScreen, readAppForScreen, readGrant, readsOnScreen, type AppForScreen, type AppScreenGrant, type AppScreenRow, type RequestScreen } from "@cobblr/platform-contract/app-screen";
import { STATION_TOKEN_ACCESS } from "@cobblr/platform-contract/station-screen";
import { mintTokenString } from "../auth/api-tokens.js";
import { meta } from "../db/meta.js";
import { registeredAppSources } from "./app-sources.js";
import { approvePairing, claimPairing, pendingPairing, requestPairing, type PairingRequest } from "./screen-pairing.js";
import { announceSignInsEnded } from "./sign-ins-ended.js";

/** The source every app screen's token carries, so the list and the removal
 *  find them and nothing else. */
export const APP_SCREEN_TOKEN_SOURCE = "app screen approval";

const isAppAddress = (address: string): boolean => appSlugOfScreenAddress(address) !== null;

export const screenNameOf = (typed: unknown, app: { name: string }): string => (typeof typed === "string" ? typed.trim().slice(0, 60) : "") || `${app.name} screen`.slice(0, 60);

/** A tablet asks to show the app `app` of the workspace `slug`. */
export async function requestAppScreen(p: { slug: string; app: string }): Promise<PairingRequest | null> {
  const address = appScreenAddress(p.app);
  return address ? requestPairing({ slug: p.slug, address }) : null;
}

export type ScreenLookup = { ok: true; request_id: string; app: AppForScreen } | { ok: false; reason: "unknown" | "other_workspace" | "too_many" | "no_app" };

/** What the code on the tablet asks for, for the owner about to approve it. */
export async function lookupAppScreen(p: { orgId: string; orgSlug: string; userId: string; code: unknown }): Promise<ScreenLookup> {
  const pending = await pendingPairing({ orgSlug: p.orgSlug, userId: p.userId, code: p.code, mine: isAppAddress });
  if (!pending.ok) return pending;
  const app = await readAppForScreen(p.orgId, appSlugOfScreenAddress(pending.address)!);
  return app ? { ok: true, request_id: pending.id, app } : { ok: false, reason: "no_app" };
}

/** What the owner chose, kept with the request until the tablet claims. */
interface ScreenAsk {
  grant: AppScreenGrant;
  signature: string;
}

export type ScreenApproval = { ok: true; request_id: string; app_slug: string; name: string } | Exclude<ScreenLookup, { ok: true }>;

/** The owner approves the tablet showing `code` for its app. */
export async function approveAppScreen(p: { orgId: string; orgSlug: string; userId: string; code: unknown; name?: unknown }): Promise<ScreenApproval> {
  const found = await lookupAppScreen(p);
  if (!found.ok) return found;
  const name = screenNameOf(p.name, found.app);
  const ask: ScreenAsk = { grant: LOOK_ONLY, signature: found.app.signature };
  if (!(await approvePairing({ id: found.request_id, orgId: p.orgId, userId: p.userId, label: name, ask }))) return { ok: false, reason: "unknown" };
  return { ok: true, request_id: found.request_id, app_slug: found.app.slug, name };
}

export type ScreenClaim = { status: "pending"; expires_at: string } | { status: "approved"; token: string; slug: string; app_slug: string; name: string } | { status: "gone" };

/** The tablet's poll: its token, once, when it was approved. */
export async function claimAppScreen(requestId: string, pollKey: unknown): Promise<ScreenClaim> {
  // role-gate: exact — an app screen is its owner's to allow, never an admin's.
  const claim = await claimPairing(requestId, pollKey, { mine: isAppAddress, approver: ["owner"] });
  if (claim.status !== "claimed") return claim;
  const { pairing } = claim;
  const appSlug = appSlugOfScreenAddress(pairing.address)!;
  const ask = (pairing.ask ?? {}) as Partial<ScreenAsk>;
  const name = pairing.label ?? appSlug;
  const { plaintext, hash, tokenPrefix } = mintTokenString();
  await meta.transaction().execute(async (trx) => {
    const token = await trx
      .insertInto("api_tokens")
      .values({
        user_id: pairing.approved_by,
        name,
        token_hash: hash,
        token_prefix: tokenPrefix,
        expires_at: null,
        scopes: [appScreenScope(appSlug)],
        source: APP_SCREEN_TOKEN_SOURCE,
        meta: { kind: "app-screen", app_slug: appSlug },
        org_id: pairing.org_id,
        access: STATION_TOKEN_ACCESS,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await trx
      .insertInto("app_screens")
      .values({
        token_id: token.id,
        org_id: pairing.org_id,
        app_slug: appSlug,
        name,
        approved_by: pairing.approved_by,
        allowed: JSON.stringify(readGrant(ask.grant)) as never,
        allowed_signature: ask.signature ?? "",
      })
      .execute();
  });
  return { status: "approved", token: plaintext, slug: pairing.slug, app_slug: appSlug, name };
}

/** The workspace's paired screens, newest first. */
export async function listAppScreens(orgId: string): Promise<AppScreenRow[]> {
  const rows = await meta
    .selectFrom("app_screens as s")
    .innerJoin("api_tokens as t", "t.id", "s.token_id")
    .innerJoin("users as u", "u.id", "s.approved_by")
    .select(["s.token_id", "s.name", "s.app_slug", "s.allowed", "s.allowed_signature", "s.created_at", "t.last_used_at", "u.display_name"])
    .where("s.org_id", "=", orgId)
    .where("t.revoked_at", "is", null)
    .orderBy("s.created_at", "desc")
    .execute();
  const apps = new Map<string, AppForScreen | null>();
  for (const slug of new Set(rows.map((r) => r.app_slug))) apps.set(slug, await readAppForScreen(orgId, slug));
  return rows.map((r) => {
    const app = apps.get(r.app_slug) ?? null;
    return {
      id: r.token_id,
      name: r.name,
      app_slug: r.app_slug,
      app_name: app?.name ?? null,
      approved_by: r.display_name || "The owner",
      created_at: r.created_at.toISOString(),
      last_seen_at: r.last_used_at ? r.last_used_at.toISOString() : null,
      grant: readGrant(r.allowed),
      held: !!app && app.signature !== r.allowed_signature,
      code_waits: !!app && !codeRunsOnScreen(app, r.allowed_signature),
      signature: app?.signature ?? null,
    };
  });
}

/** Stop one screen. Its token ends here, and the stream it holds asks again
 *  whether it stands and closes. Null when there was none to stop. */
export async function removeAppScreen(orgId: string, id: string): Promise<{ name: string } | null> {
  const row = await meta
    .updateTable("api_tokens")
    .set({ revoked_at: new Date() })
    .where("id", "=", id)
    .where("org_id", "=", orgId)
    .where("source", "=", APP_SCREEN_TOKEN_SOURCE)
    .where("revoked_at", "is", null)
    .returning(["user_id", "name"])
    .executeTakeFirst();
  if (!row) return null;
  announceSignInsEnded(row.user_id);
  return { name: row.name };
}

/** What one screen may do, as the owner says it now, for the app as it is now. */
export async function setScreenGrant(p: { orgId: string; id: string; seen: string; decide: (was: AppScreenGrant) => Promise<{ grant: AppScreenGrant } | { refusal: { status: number; code: string; message: string } }> }): Promise<{ ok: true; name: string; grant: AppScreenGrant } | { ok: false; refusal: { status: number; code: string; message: string } }> {
  const gone = { ok: false as const, refusal: { status: 404, code: "not_found", message: "No such screen." } };
  const row = await meta
    .selectFrom("app_screens as s")
    .innerJoin("api_tokens as t", "t.id", "s.token_id")
    .select(["s.app_slug", "s.name", "s.allowed"])
    .where("s.token_id", "=", p.id)
    .where("s.org_id", "=", p.orgId)
    .where("t.revoked_at", "is", null)
    .executeTakeFirst();
  if (!row) return gone;
  const app = await readAppForScreen(p.orgId, row.app_slug);
  if (!app) return { ok: false, refusal: { status: 409, code: "app_not_found", message: "The app this screen showed is gone, so there is nothing to allow it." } };
  if (app.signature !== p.seen) return { ok: false, refusal: { status: 409, code: "app_changed_since", message: "The app changed while you were looking. Read it again, then allow it." } };
  const decided = await p.decide(readGrant(row.allowed));
  if ("refusal" in decided) return { ok: false, refusal: decided.refusal };
  await meta
    .updateTable("app_screens")
    .set({ allowed: JSON.stringify(decided.grant) as never, allowed_signature: app.signature, updated_at: new Date() })
    .where("token_id", "=", p.id)
    .execute();
  announceScreenChanged(p.id);
  return { ok: true, name: row.name, grant: decided.grant };
}

type Listener = () => void;
// SINGLE-PROCESS-SAFE: tells the stream this process holds open; a screen on another process reads its permissions again on its next beat.
const listeners = new Map<string, Set<Listener>>();

/** Told when what this screen may do changed. */
export function onScreenChanged(id: string, fn: Listener): () => void {
  let set = listeners.get(id);
  if (!set) listeners.set(id, (set = new Set()));
  set.add(fn);
  return () => {
    set!.delete(fn);
    if (set!.size === 0) listeners.delete(id);
  };
}

export function announceScreenChanged(id: string): void {
  for (const fn of [...(listeners.get(id) ?? [])]) fn();
}

/** A screen that only listens still counts as seen. */
export async function screenSeen(id: string): Promise<void> {
  await meta.updateTable("api_tokens").set({ last_used_at: new Date() }).where("id", "=", id).where("revoked_at", "is", null).execute();
}

// ── Every request a screen makes ───────────────────────────────────────────

export type ScreenVerdict = { ok: true; screen: RequestScreen } | { ok: false; status: number; code: string; message: string };

const refused = (code: string, message: string, status = 403): ScreenVerdict => ({ ok: false, status, code, message });

/** The path inside the workspace `orgSlug`, or null for any other address. */
function insideWorkspace(originalUrl: string, orgSlug: string): string | null {
  const path = originalUrl.split("?")[0] ?? "";
  const root = `/api/v1/orgs/${orgSlug}/`;
  return path.startsWith(root) ? path.slice(root.length - 1) : null;
}

/** Who this screen is and whether it may ask this, from its row and from the
 *  app as it stands now. Asked by requireAuth before any handler, so an
 *  address nobody thought of is refused, not reached. */
export async function judgeScreenRequest(p: { tokenId: string; orgId: string | null; orgSlug: string | null; appSlug: string; method: string; originalUrl: string }): Promise<ScreenVerdict> {
  const OUTSIDE = "This screen shows one app and reads only what that app reads.";
  if (!p.orgId || !p.orgSlug) return refused("app_screen_out_of_scope", OUTSIDE);
  const rel = insideWorkspace(p.originalUrl, p.orgSlug);
  if (rel === null) return refused("app_screen_out_of_scope", OUTSIDE);
  const row = await meta
    .selectFrom("app_screens")
    .select(["name", "app_slug", "approved_by", "allowed", "allowed_signature"])
    .where("token_id", "=", p.tokenId)
    .where("org_id", "=", p.orgId)
    .executeTakeFirst();
  if (!row || row.app_slug !== p.appSlug) return refused("app_screen_removed", "This screen was removed. Pair it again to use it.", 401);
  const app = await readAppForScreen(p.orgId, row.app_slug);
  if (!app) return refused("app_screen_app_gone", "The app this screen showed is gone. Its owner can pair the screen to another.");
  if (!appScreenMay({ slug: app.slug, reads: readsOnScreen(app, row.allowed_signature) }, p.method, rel, registeredAppSources())) return refused("app_screen_out_of_scope", OUTSIDE);
  return {
    ok: true,
    screen: {
      id: p.tokenId,
      name: row.name,
      app_slug: row.app_slug,
      approved_by: row.approved_by,
      grant: readGrant(row.allowed),
      signature: app.signature,
      held: app.signature !== row.allowed_signature,
      code_runs: codeRunsOnScreen(app, row.allowed_signature),
    },
  };
}

/** A picture's address names a file and no record, so the clamp cannot tell
 *  whose it is. This asks: it is the picture of a question the app shows, or some record it belongs to is of a kind the app
 *  reads, and is not one kept from everyone outside. */
export async function screenMaySeePicture(p: { orgId: string; appSlug: string; codeRuns: boolean; originalUrl: string; attachedTo: (fileId: string) => Promise<Array<{ kind: string; id: string }>> }): Promise<boolean> {
  const rel = (p.originalUrl.split("?")[0] ?? "").replace(/^\/api\/v1\/orgs\/[^/]+/, "");
  const fileId = APP_SCREEN_PICTURE.exec(rel)?.[1];
  if (!fileId) return true;
  const app = await readAppForScreen(p.orgId, p.appSlug);
  if (!app) return false;
  const reads = p.codeRuns ? app.reads : app.blockReads;
  if (reads.questions && (await (await import("./screen-questions.js")).openQuestions(p.orgId)).some((q) => q.imageFileId?.toLowerCase() === fileId.toLowerCase())) return true;
  const { baseKindOf } = await import("./entities.js");
  const kinds = new Set<string>();
  for (const k of reads.kinds) {
    kinds.add(k);
    kinds.add(await baseKindOf(p.orgId, k).catch(() => k));
  }
  const of = (await p.attachedTo(fileId)).filter((r) => kinds.has(r.kind));
  if (!of.length) return false;
  const { heldInside } = await import("./record-access.js");
  const kept = await heldInside(p.orgId, of.map((r) => r.id));
  return of.some((r) => !kept.has(r.id.toLowerCase()) && !kept.has(r.id));
}
