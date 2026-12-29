// An address proven by something only its owner could do (a sign-in through a
// verified central account, a link sent to it, a reset sent to it) meets an
// account made with it that was never confirmed.
//
// Where the server requires confirmation before an account works, an account
// nobody ever used is somebody's sign-up waiting on the mail: whoever made it
// loses the password and linked sign-ins, in the transaction that marks the
// address proven. "Never used" is all of: no sign-in, no token, no connection,
// nothing done after it was made. An account can be unconfirmed and in use
// (a sign-in link, a reset, or the requirement switched on later), and nothing
// of such an account ever ends by itself.
//
// Then, and everywhere else (the self-host default, where nearly every real
// account is unconfirmed), the person who proved the address is asked once whether what the account holds is theirs, and only the
// session that proved it may answer. A person already signed in as the account
// in the browser that used the link is the same person: confirmed, no question.
// A password reset still ends the sign-ins (it sets a new password); its
// tokens and connections go under the question.

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { Kysely } from "kysely";
import { meta } from "../db/meta.js";
import type { MetaDB } from "../db/schema.js";
import { endSignIns } from "./sign-ins-ended.js";
import { sendAuthEmail } from "./hosted-seams.js";

export type Proof = { kind: "already" } | { kind: "confirmed" } | { kind: "taken_over" } | { kind: "asked"; nonce: string; first: boolean };

export interface ProveOptions {
  /** The server refuses to let an unconfirmed account work. */
  requireConfirmation: boolean;
  /** The request already carried a live sign-in as this very account. */
  signedInAsThem?: boolean;
  /** A password reset: the new hash, written with the proof; its sign-ins end whatever the answer. */
  resetHash?: string;
}

/** A nonce answers only for the address it was made for. */
export const addressNonceHash = (nonce: string, email: string) => createHash("sha256").update(`${email.toLowerCase()}\n${nonce}`).digest("hex");

async function holdings(db: Kysely<MetaDB>, userId: string): Promise<{ tokens: number; connections: number }> {
  const now = new Date();
  const tokens = await db
    .selectFrom("api_tokens")
    .select("id")
    .where("user_id", "=", userId)
    .where("revoked_at", "is", null)
    .where((eb) => eb.or([eb("expires_at", "is", null), eb("expires_at", ">", now)]))
    .execute();
  const connections = await db.selectFrom("oauth_grants").select("id").where("user_id", "=", userId).where("revoked_at", "is", null).execute();
  return { tokens: tokens.length, connections: connections.length };
}

/** Signing up writes its own lines at once; anything later is a person using the account. */
const SIGNUP_WRITES_MS = 5 * 60_000;

async function everUsed(db: Kysely<MetaDB>, userId: string): Promise<boolean> {
  const held = await holdings(db, userId);
  if (held.tokens + held.connections > 0) return true;
  const u = await db.selectFrom("users").select(["created_at", "last_login_at"]).where("id", "=", userId).executeTakeFirst();
  if (!u) return false;
  if (u.last_login_at) return true;
  const later = new Date(new Date(u.created_at).getTime() + SIGNUP_WRITES_MS);
  return !!(await db.selectFrom("activity_log").select("id").where("user_id", "=", userId).where("occurred_at", ">", later).limit(1).executeTakeFirst());
}

async function endEverything(trx: Kysely<MetaDB>, userId: string, at: Date, password_hash: string): Promise<void> {
  await endSignIns(trx, userId, at, { password_hash, must_reset_password: false, identity_id: null });
  await trx.updateTable("api_tokens").set({ revoked_at: at }).where("user_id", "=", userId).where("revoked_at", "is", null).execute();
  await trx.updateTable("oauth_grants").set({ revoked_at: at }).where("user_id", "=", userId).where("revoked_at", "is", null).execute();
  await trx.deleteFrom("user_oidc_links").where("user_id", "=", userId).execute();
}

export async function proveAddress(db: Kysely<MetaDB>, userId: string, opts: ProveOptions): Promise<Proof> {
  const run = async (trx: Kysely<MetaDB>): Promise<Proof> => {
    const at = new Date();
    // A new nonce for this proof: only a session that carries it may answer.
    const ask = async (set: { address_question_at?: Date } = {}): Promise<Proof> => {
      const nonce = randomBytes(24).toString("base64url");
      const { email } = await trx.selectFrom("users").select("email").where("id", "=", userId).executeTakeFirstOrThrow();
      await trx.updateTable("users").set({ ...set, address_question_hash: addressNonceHash(nonce, email) }).where("id", "=", userId).execute();
      const first = !!set.address_question_at;
      // A change of address already asked for stays dead, whatever the answer.
      if (first) await trx.updateTable("auth_email_change_tokens").set({ consumed_at: at }).where("user_id", "=", userId).where("kind", "=", "confirm").where("consumed_at", "is", null).execute();
      return { kind: "asked", nonce, first };
    };
    const before = await trx.selectFrom("users").select(["password_hash"]).where("id", "=", userId).executeTakeFirst();
    const claimed = await trx
      .updateTable("users")
      .set({ email_verified_at: at })
      .where("id", "=", userId)
      .where("email_verified_at", "is", null)
      .returning("id")
      .executeTakeFirst();
    if (!claimed) {
      // Confirmed before, and the question still open: the sign-in that could answer it may be gone, so this proof can.
      const open = await trx.selectFrom("users").select(["address_question_hash"]).where("id", "=", userId).forUpdate().executeTakeFirst();
      if (!open?.address_question_hash) return { kind: "already" };
      if (opts.resetHash !== undefined) await endSignIns(trx, userId, at, { password_hash: opts.resetHash, must_reset_password: false });
      return ask();
    }
    if (opts.signedInAsThem) return { kind: "confirmed" };
    if (opts.requireConfirmation && !(await everUsed(trx, userId))) {
      await endEverything(trx, userId, at, opts.resetHash ?? "");
      return { kind: "taken_over" };
    }
    if (opts.resetHash !== undefined) await endSignIns(trx, userId, at, { password_hash: opts.resetHash, must_reset_password: false });
    const held = await holdings(trx, userId);
    const hadPassword = opts.resetHash === undefined && !!before?.password_hash;
    if (!hadPassword && held.tokens + held.connections === 0) return { kind: "confirmed" };
    return ask({ address_question_at: at });
  };
  return db.isTransaction ? run(db) : db.transaction().execute(run);
}

export interface AddressQuestion {
  asked_at: string;
  has_password: boolean;
  tokens: number;
  connections: number;
}

/** The pending question on an account, or null. */
export async function addressQuestion(userId: string): Promise<AddressQuestion | null> {
  const u = await meta.selectFrom("users").select(["address_question_at", "password_hash"]).where("id", "=", userId).executeTakeFirst();
  if (!u?.address_question_at) return null;
  const held = await holdings(meta, userId);
  return { asked_at: new Date(u.address_question_at).toISOString(), has_password: !!u.password_hash, ...held };
}

/** The sentence both the app and the email put to the person. */
export function questionSentence(q: Pick<AddressQuestion, "has_password" | "tokens" | "connections">): string {
  const parts = [
    q.has_password ? "a password" : null,
    q.tokens ? `${q.tokens} API token${q.tokens === 1 ? " or bridge key" : "s or bridge keys"}` : null,
    q.connections ? `${q.connections} assistant connection${q.connections === 1 ? "" : "s"}` : null,
  ].filter((p): p is string => p !== null);
  const held = parts.length > 1 ? `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}` : parts[0];
  const start = "This account was set up before your address was confirmed.";
  return held ? `${start} It already has ${held}. Did you set ${parts.length > 1 || q.tokens > 1 || q.connections > 1 ? "those" : "that"} up?` : `${start} It may be signed in somewhere else. Were those sign-ins yours?`;
}

export async function emailAddressQuestion(userId: string, email: string): Promise<void> {
  const q = await addressQuestion(userId);
  if (!q) return;
  await sendAuthEmail({
    to: email,
    subject: "Were these sign-ins yours?",
    text: `${questionSentence(q)}\n\nOpen the app: it asks you to answer "Yes, keep them" or "No, end them all". Until you answer, the question stays on your account page.`,
    kind: "notification",
  }).catch((err) => console.error("[address-question] email failed:", (err as Error).message));
}

/** Answer it. Only the session that proved the address (its `aq` claim) may; true when it did. "end" returns whether it ended things. */
export async function answerAddressQuestion(userId: string, nonce: string | null, answer: "keep" | "end"): Promise<"answered" | "not_yours_to_answer" | "no_question"> {
  return meta.transaction().execute(async (trx) => {
    const u = await trx.selectFrom("users").select(["address_question_hash", "email"]).where("id", "=", userId).forUpdate().executeTakeFirst();
    if (!u?.address_question_hash) return "no_question";
    const a = Buffer.from(addressNonceHash(nonce ?? "", u.email));
    const b = Buffer.from(u.address_question_hash);
    if (!nonce || a.length !== b.length || !timingSafeEqual(a, b)) return "not_yours_to_answer";
    if (answer === "end") await endEverything(trx, userId, new Date(), "");
    await trx.updateTable("users").set({ address_question_at: null, address_question_hash: null }).where("id", "=", userId).execute();
    return "answered";
  });
}
