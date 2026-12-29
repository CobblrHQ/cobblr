// A consent (Gmail, Google Drive, Discord, a single sign-on link) finishes
// only in the browser that started it. Starting sets a short-lived cookie and
// puts its hash in the signed state; finishing needs the cookie whose hash the
// state carries, so a consent screen answered in anyone else's browser stores
// nothing on the starter's account.

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { Request, Response } from "express";

export type ConsentFlow = "gmail" | "drive" | "discord" | "oidc";

const TTL_SECONDS = 10 * 60;
// The cookie is only ever sent to the API, which every callback lives under.
const COOKIE_PATH = "/api/v1";

const cookieName = (flow: ConsentFlow) => `cb_consent_${flow}`;
const hashOf = (secret: string) => createHash("sha256").update(secret).digest("base64url");

function readCookie(req: Pick<Request, "headers">, name: string): string | null {
  const raw = req.headers.cookie;
  if (!raw) return null;
  for (const part of raw.split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return null;
}

/** Begin a consent: set the browser's cookie and return the hash to carry in
 *  the signed state. */
export function startConsent(req: Pick<Request, "secure">, res: Pick<Response, "append">, flow: ConsentFlow): string {
  const secret = randomBytes(32).toString("base64url");
  const attrs = [`${cookieName(flow)}=${secret}`, `Path=${COOKIE_PATH}`, `Max-Age=${TTL_SECONDS}`, "HttpOnly", "SameSite=Lax"];
  if (req.secure) attrs.push("Secure");
  res.append("Set-Cookie", attrs.join("; "));
  return hashOf(secret);
}

/** Finish a consent: true only when this browser holds the cookie whose hash
 *  the state carried. The cookie is spent either way. */
export function finishConsent(req: Pick<Request, "headers" | "secure">, res: Pick<Response, "append">, flow: ConsentFlow, boundHash: string | null | undefined): boolean {
  const secret = readCookie(req, cookieName(flow));
  const expired = [`${cookieName(flow)}=`, `Path=${COOKIE_PATH}`, "Max-Age=0", "HttpOnly", "SameSite=Lax", ...(req.secure ? ["Secure"] : [])];
  res.append("Set-Cookie", expired.join("; "));
  if (!secret || !boundHash) return false;
  const a = Buffer.from(hashOf(secret));
  const b = Buffer.from(boundHash);
  return a.length === b.length && timingSafeEqual(a, b);
}
