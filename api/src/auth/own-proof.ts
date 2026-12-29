// The caller's own proof, for an action that sets a sign-in: a sign-in made in
// the last ten minutes, or their current password, tried no oftener than the
// sign-in form allows.

import type { Request, Response } from "express";
import { meta } from "../db/meta.js";
import { IP_LIMITS_OFF, makeIpLimiter } from "../platform/ip-limiter.js";
import { isLocked } from "./lockout.js";
import { CURRENT_PASSWORD_UNCHECKABLE, passwordNeedsReset, verifyPassword } from "./password.js";
import { clearLoginAttempts, readLoginAttempt, recordFailedLogin } from "./password-login.js";

export const RECENT_SIGN_IN_SEC = 10 * 60;

export function signedInRecently(signedInAt: number | null | undefined, now = Date.now()): boolean {
  if (typeof signedInAt !== "number") return false;
  const ago = now / 1000 - signedInAt;
  // A minute of clock difference; a time further ahead says nothing.
  return ago >= -60 && ago <= RECENT_SIGN_IN_SEC;
}

export interface ProofRefusal {
  status: 403 | 429;
  code: "sign_in_again" | "password_needed" | "bad_current_password" | "too_many_tries";
  message: string;
}

/** A refusal that asks who you are, not one about the thing asked for. */
export const isProofCode = (code: string | undefined): code is ProofRefusal["code"] =>
  code === "sign_in_again" || code === "password_needed" || code === "bad_current_password" || code === "too_many_tries";

/** For a route: answers the refusal and returns true when the caller has not
 *  proven themselves (`current_password` in the body, or a recent sign-in). */
export async function refusedWithoutProof(req: Request, res: Response): Promise<boolean> {
  const given = (req.body as { current_password?: unknown } | undefined)?.current_password;
  const refusal = await ownProofRefusal(req.session!, typeof given === "string" ? given : undefined);
  if (!refusal) return false;
  res.status(refusal.status).json({ error: { code: refusal.code, message: refusal.message } });
  return true;
}

export async function ownProofRefusal(who: { id: string; signed_in_at?: number | null }, password?: string, now = new Date()): Promise<ProofRefusal | null> {
  if (signedInRecently(who.signed_in_at, now.getTime())) return null;
  const user = await meta.selectFrom("users").select("password_hash").where("id", "=", who.id).executeTakeFirstOrThrow();
  if (!user.password_hash) return { status: 403, code: "sign_in_again", message: "Sign out, sign in again, then do this within 10 minutes." };
  if (!password) return { status: 403, code: "password_needed", message: "Give your current password, or sign in again and do this within 10 minutes." };
  return checkCurrentPassword(who.id, user.password_hash, password, undefined, now);
}

// Wrong passwords from one address, whoever they name. A right one is given back.
const fromOneAddress = makeIpLimiter(60_000, 30);

/** Is this the account's current password? Every door that asks it for a
 *  signed-in person counts its wrong tries here, per account and per address. */
export async function checkCurrentPassword(userId: string, passwordHash: string, password: string | undefined, ip?: string, now = new Date()): Promise<ProofRefusal | null> {
  const tooMany: ProofRefusal = { status: 429, code: "too_many_tries", message: "Too many wrong passwords. Wait a while, then try again." };
  const wrong: ProofRefusal = { status: 403, code: "bad_current_password", message: "Current password is incorrect." };
  if (!password) return wrong;
  if (ip && !IP_LIMITS_OFF && !fromOneAddress(ip)) return tooMany;
  const bucket = `reauth:${userId}`;
  const tried = await readLoginAttempt(bucket);
  if (tried && isLocked(tried.locked_until, now)) return tooMany;
  // Not a wrong try: this server cannot check it at all.
  if (passwordNeedsReset(passwordHash)) return { ...wrong, message: CURRENT_PASSWORD_UNCHECKABLE };
  if (!(await verifyPassword(password, passwordHash))) {
    await recordFailedLogin(bucket, now);
    return wrong;
  }
  if (ip) fromOneAddress.takeBack(ip);
  await clearLoginAttempts(bucket);
  return null;
}
