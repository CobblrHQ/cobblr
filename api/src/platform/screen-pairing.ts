// Pairing a screen nobody signs in on: the code it shows, the approval typed
// on a phone, and the one claim that mints its token. A scan station (#4640)
// and an app's wall screen (#10295) are both this; what each is allowed is
// decided by the caller, never here.
//
// The screen asks and gets a short code to show and a poll key it keeps. A
// person in the workspace approves the code on their own screen. The screen's
// next poll claims, once. No password is typed on a shared screen, and no
// token is stored here: only hashes of the code and the poll key are kept.

import { createHash, randomBytes, randomInt } from "node:crypto";
import { meta } from "../db/meta.js";
import { IP_LIMITS_OFF, makeIpLimiter } from "./ip-limiter.js";
import { roleSatisfies, type OrgRoleName } from "@cobblr/platform-contract/org-roles";
import {
  STATION_CODE_ALPHABET,
  STATION_CODE_LENGTH,
  STATION_REQUEST_TTL_MS,
  normalizeStationCode,
} from "@cobblr/platform-contract/station-screen";

export const sha = (s: string) => createHash("sha256").update(s).digest("hex");

export type PairingRequest = { request_id: string; poll_key: string; code: string; expires_at: string };

/** A screen asks to become what lives at `address` in the workspace `slug`.
 *  The caller has checked the address. Whether the workspace exists is not
 *  said: the code is only worth anything to someone signed in to it. */
export async function requestPairing(p: { slug: string; address: string }): Promise<PairingRequest | null> {
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/i.test(p.slug)) return null;
  await meta.deleteFrom("station_device_requests").where("expires_at", "<", new Date()).execute();
  const pollKey = randomBytes(24).toString("base64url");
  const expires = new Date(Date.now() + STATION_REQUEST_TTL_MS);
  // A clash of two live codes is about one in 9e8 per pair; the unique index
  // refuses it, and a second draw goes through.
  for (let attempt = 0; attempt < 3; attempt++) {
    let code = "";
    for (let i = 0; i < STATION_CODE_LENGTH; i++) code += STATION_CODE_ALPHABET[randomInt(STATION_CODE_ALPHABET.length)];
    const row = await meta
      .insertInto("station_device_requests")
      .values({ code_hash: sha(code), poll_hash: sha(pollKey), org_slug: p.slug, address: p.address, expires_at: expires })
      .onConflict((oc) => oc.column("code_hash").doNothing())
      .returning(["id"])
      .executeTakeFirst();
    if (row) return { request_id: row.id, poll_key: pollKey, code, expires_at: expires.toISOString() };
  }
  return null;
}

/** Wrong codes one person may type in a minute. Counted per person, not per
 *  address, so moving to another network buys no more tries. */
export const WRONG_CODES_A_MINUTE = 10;
const wrongCodes = makeIpLimiter(60_000, WRONG_CODES_A_MINUTE);

export type PendingPairing = { ok: true; id: string; address: string } | { ok: false; reason: "unknown" | "other_workspace" | "too_many" };

/** The request waiting behind a code, for the person about to approve it.
 *  `mine` says which addresses the caller approves: a station's code means
 *  nothing to an app's approval, and the other way round. */
export async function pendingPairing(p: { orgSlug: string; userId: string; code: unknown; mine: (address: string) => boolean }): Promise<PendingPairing> {
  if (!IP_LIMITS_OFF && !wrongCodes(p.userId)) return { ok: false, reason: "too_many" };
  const code = normalizeStationCode(p.code);
  if (!code) return { ok: false, reason: "unknown" };
  const pending = await meta
    .selectFrom("station_device_requests")
    .select(["id", "org_slug", "address"])
    .where("code_hash", "=", sha(code))
    .where("approved_at", "is", null)
    .where("expires_at", ">", new Date())
    .executeTakeFirst();
  if (!pending || !p.mine(pending.address)) return { ok: false, reason: "unknown" };
  if (pending.org_slug !== p.orgSlug) return { ok: false, reason: "other_workspace" };
  wrongCodes.takeBack(p.userId);
  return { ok: true, id: pending.id, address: pending.address };
}

/** The approval, once: it names the person, the workspace and what to call
 *  the screen, and keeps `ask` for the claim. */
export async function approvePairing(p: { id: string; orgId: string; userId: string; label: string; ask?: unknown }): Promise<boolean> {
  const done = await meta
    .updateTable("station_device_requests")
    .set({
      approved_by: p.userId,
      approved_org: p.orgId,
      approved_at: new Date(),
      label: p.label,
      ...(p.ask === undefined ? {} : { ask: JSON.stringify(p.ask) as never }),
    })
    .where("id", "=", p.id)
    .where("approved_at", "is", null)
    .returning(["id"])
    .executeTakeFirst();
  return !!done;
}

export interface ClaimedPairing {
  approved_by: string;
  org_id: string;
  slug: string;
  address: string;
  label: string | null;
  ask: unknown;
}

export type PairingClaim = { status: "pending"; expires_at: string } | { status: "claimed"; pairing: ClaimedPairing } | { status: "gone" };

/** The screen's poll. Once approved, the first claim marks the request claimed
 *  in one statement, so two tabs racing with one poll key get one token.
 *  Whoever approved must still be able to: an approval by someone since
 *  removed does not outlive them. */
export async function claimPairing(requestId: string, pollKey: unknown, p: { mine: (address: string) => boolean; approver: OrgRoleName[] }): Promise<PairingClaim> {
  if (typeof pollKey !== "string" || !/^[0-9a-f-]{36}$/.test(requestId)) return { status: "gone" };
  const row = await meta
    .selectFrom("station_device_requests")
    .select(["expires_at", "approved_at", "claimed_at", "address"])
    .where("id", "=", requestId)
    .where("poll_hash", "=", sha(pollKey))
    .executeTakeFirst();
  if (!row || row.claimed_at || !p.mine(row.address)) return { status: "gone" };
  if (!row.approved_at) {
    return row.expires_at > new Date() ? { status: "pending", expires_at: row.expires_at.toISOString() } : { status: "gone" };
  }
  const claimed = await meta
    .updateTable("station_device_requests")
    .set({ claimed_at: new Date() })
    .where("id", "=", requestId)
    .where("claimed_at", "is", null)
    .returning(["approved_by", "approved_org", "address", "label", "ask"])
    .executeTakeFirst();
  if (!claimed?.approved_by || !claimed.approved_org) return { status: "gone" };
  const who = await meta
    .selectFrom("org_memberships as m")
    .innerJoin("orgs as o", "o.id", "m.org_id")
    .innerJoin("users as u", "u.id", "m.user_id")
    .select(["o.slug", "m.role", "u.active"])
    .where("m.org_id", "=", claimed.approved_org)
    .where("m.user_id", "=", claimed.approved_by)
    .executeTakeFirst();
  if (!who || !who.active || !roleSatisfies(who.role, p.approver)) return { status: "gone" };
  return {
    status: "claimed",
    pairing: { approved_by: claimed.approved_by, org_id: claimed.approved_org, slug: who.slug, address: claimed.address, label: claimed.label, ask: claimed.ask ?? null },
  };
}
