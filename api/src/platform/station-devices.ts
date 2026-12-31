// Approving a tablet as a station, without signing in on it (#4640).
//
// A tablet opens a station address (`/station/<workspace>/<address>`) and asks
// to be approved: it gets a short code to show and a poll key it keeps. An
// owner or admin of the workspace types the code (or scans the tablet's QR)
// on their own screen. The tablet's next poll claims a token that reaches
// only that station: scope `station:<address>`, held to the workspace, able
// to change records and never settings. No password is typed on a shared
// screen, and no token is stored here: it is minted when the tablet claims
// it, once. The code and the claim are screen-pairing.ts, shared with an
// app's wall screen (#10295). Revoking it (Configuration → Devices) ends the tablet's access.

import { ADMIN_TIER } from "@cobblr/platform-contract/org-roles";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { sql } from "kysely";
import { meta } from "../db/meta.js";
import { mintTokenString } from "../auth/api-tokens.js";
import { STATION_CREW_TOKEN_SOURCE } from "./station-crews.js";
import { approvePairing, claimPairing, pendingPairing, requestPairing, sha, type PairingRequest } from "./screen-pairing.js";
import { announceSignInsEnded } from "./sign-ins-ended.js";
import { roleSatisfies } from "@cobblr/platform-contract/org-roles";
import { roomMayOf, type RoomMay } from "@cobblr/platform-contract/room-question-rules";
import {
  STATION_TOKEN_ACCESS,
  isStationAddress,
  stationAddressOfScope,
  stationDeviceName,
  stationLabelOf,
  stationScope,
  stationQrName,
  stationQrScope,
} from "@cobblr/platform-contract/station-screen";

/** The source every station token carries, so the list and the revoke find
 *  them and nothing else. */
export const STATION_TOKEN_SOURCE = "station approval";

export type StationRequest = PairingRequest;

/** A tablet asks to become the station at `address` of the workspace `slug`. */
export async function requestStationApproval(p: { slug: string; address: string }): Promise<StationRequest | null> {
  return isStationAddress(p.address) ? requestPairing(p) : null;
}

export type ApproveResult =
  | { ok: true; address: string; label: string }
  | { ok: false; reason: "unknown" | "other_workspace" | "too_many" };

/** An owner or admin approves the tablet showing `code`. The approval names
 *  the person and the workspace; the token is minted at the claim. */
export async function approveStation(p: { orgId: string; orgSlug: string; userId: string; code: unknown; label?: string | null }): Promise<ApproveResult> {
  const pending = await pendingPairing({ orgSlug: p.orgSlug, userId: p.userId, code: p.code, mine: isStationAddress });
  if (!pending.ok) return pending;
  const label = (p.label ?? "").trim().slice(0, 60) || stationLabelOf(pending.address);
  if (!(await approvePairing({ id: pending.id, orgId: p.orgId, userId: p.userId, label }))) return { ok: false, reason: "unknown" };
  return { ok: true, address: pending.address, label };
}

export type ClaimResult =
  | { status: "pending"; expires_at: string }
  | { status: "approved"; token: string; slug: string; address: string; label: string }
  | { status: "gone" };

/** The tablet's poll: its token, once, when it was approved. */
export async function claimStation(requestId: string, pollKey: unknown): Promise<ClaimResult> {
  const claim = await claimPairing(requestId, pollKey, { mine: isStationAddress, approver: [...ADMIN_TIER] });
  if (claim.status !== "claimed") return claim;
  const { pairing } = claim;
  const label = pairing.label ?? stationLabelOf(pairing.address);
  const { plaintext, hash, tokenPrefix } = mintTokenString();
  await meta
    .insertInto("api_tokens")
    .values({
      user_id: pairing.approved_by,
      name: stationDeviceName(label),
      token_hash: hash,
      token_prefix: tokenPrefix,
      expires_at: null,
      scopes: [stationScope(pairing.address)],
      source: STATION_TOKEN_SOURCE,
      meta: { kind: "station", address: pairing.address, label },
      org_id: pairing.org_id,
      access: STATION_TOKEN_ACCESS,
    })
    .execute();
  return { status: "approved", token: plaintext, slug: pairing.slug, address: pairing.address, label };
}

export interface StationDevice {
  id: string;
  name: string;
  address: string;
  label: string;
  approved_by: string;
  created_at: string;
  last_used_at: string | null;
  /** What this screen may answer in the printer room, beside saying what a person sees. */
  room: RoomMay;
}

/** The approved station devices of a workspace, newest first. */
export async function listStationDevices(orgId: string): Promise<StationDevice[]> {
  const rows = await meta
    .selectFrom("api_tokens as t")
    .innerJoin("users as u", "u.id", "t.user_id")
    .select(["t.id", "t.name", "t.scopes", "t.meta", "t.created_at", "t.last_used_at", "u.display_name", "u.email"])
    .where("t.org_id", "=", orgId)
    .where("t.source", "=", STATION_TOKEN_SOURCE)
    .where("t.revoked_at", "is", null)
    .orderBy("t.created_at", "desc")
    .execute();
  return rows.flatMap((r) => {
    const address = (r.scopes ?? []).map(stationAddressOfScope).find((a): a is string => !!a);
    if (!address) return [];
    const m = (r.meta ?? {}) as { label?: unknown; room?: unknown };
    return [{
      id: r.id,
      name: r.name,
      address,
      label: typeof m.label === "string" ? m.label : stationLabelOf(address),
      approved_by: r.display_name || r.email,
      created_at: r.created_at.toISOString(),
      last_used_at: r.last_used_at ? r.last_used_at.toISOString() : null,
      room: roomMayOf(m.room),
    }];
  });
}

/** What one paired screen may answer in the printer room (#10292). Kept with
 *  the screen's own approval, so it ends with it and a screen approved again
 *  starts with nothing allowed. False when there is no such screen. */
export async function setStationRoom(orgId: string, tokenId: string, may: RoomMay): Promise<boolean> {
  const r = await meta
    .updateTable("api_tokens")
    // jsonb-object-ok: one key of a small document, set beside what it holds.
    .set({ meta: sql`coalesce(meta, '{}'::jsonb) || jsonb_build_object('room', ${JSON.stringify(may)}::jsonb)` as never })
    .where("id", "=", tokenId)
    .where("org_id", "=", orgId)
    .where("source", "=", STATION_TOKEN_SOURCE)
    .where("revoked_at", "is", null)
    .executeTakeFirst();
  return Number(r.numUpdatedRows ?? 0) > 0;
}

export interface RoomScreen {
  label: string;
  may: RoomMay;
  /** A member picked their name on it, and this request is theirs. */
  crew: boolean;
}

/** The paired screen behind a request, with what its owner allows it, or null
 *  for a token that is not a station's. Read on every ask: a permission taken
 *  away holds from the next press. */
export async function roomScreenOf(orgId: string, tokenId: string | null, scopes: readonly string[]): Promise<RoomScreen | null> {
  if (!tokenId || !scopes.some((s) => stationAddressOfScope(s))) return null;
  const own = await meta.selectFrom("api_tokens").select(["id", "meta", "source"]).where("id", "=", tokenId).where("org_id", "=", orgId).executeTakeFirst();
  if (!own) return null;
  const crew = own.source === STATION_CREW_TOKEN_SOURCE;
  if (!crew && own.source !== STATION_TOKEN_SOURCE) return null;
  const deviceId = crew ? (own.meta as { device_token_id?: unknown } | null)?.device_token_id : own.id;
  if (typeof deviceId !== "string") return null;
  const device = await meta
    .selectFrom("api_tokens")
    .select(["name", "meta"])
    .where("id", "=", deviceId)
    .where("org_id", "=", orgId)
    .where("source", "=", STATION_TOKEN_SOURCE)
    .where("revoked_at", "is", null)
    .executeTakeFirst();
  if (!device) return null;
  return { label: device.name, may: roomMayOf((device.meta as { room?: unknown } | null)?.room), crew };
}

/** Stop one station device. True when there was one to stop. */
export async function revokeStationDevice(orgId: string, tokenId: string): Promise<boolean> {
  const r = await meta
    .updateTable("api_tokens")
    .set({ revoked_at: new Date() })
    .where("id", "=", tokenId)
    .where("org_id", "=", orgId)
    .where("source", "=", STATION_TOKEN_SOURCE)
    .where("revoked_at", "is", null)
    .returning("user_id")
    .executeTakeFirst();
  // The members picked on that screen stop with it (#8845).
  const picked = await meta
    .updateTable("api_tokens")
    .set({ revoked_at: new Date() })
    .where("org_id", "=", orgId)
    .where("source", "=", STATION_CREW_TOKEN_SOURCE)
    .where("revoked_at", "is", null)
    .where(sql<boolean>`meta->>'device_token_id' = ${tokenId}`)
    .returning("user_id")
    .execute();
  // Its open stream closes now, not at its next check: a stopped screen shows nothing.
  if (r) for (const userId of new Set([r.user_id, ...picked.map((t) => t.user_id)])) announceSignInsEnded(userId);
  return !!r;
}

// ── A station's kitchen QR (#5353) ───────────────────────────────────────
// The owner, of the kitchen station: "a qr label with the link should let me
// (or anyone else?) do the same thing from their phone." A member signed in
// on their phone needs nothing here: the station's routes take them as
// themselves. For someone with no account, an owner or admin turns the QR on
// and prints it. Its link carries a key; a phone that opens it claims a token
// with scope `station-qr:<address>`, which reaches that station's lookup and
// only the presses the owner ticked (core-scan checks which). Printing a new
// label replaces the key and revokes every token the old one gave out.

/** The source every kitchen QR token carries, so rotation finds them. */
export const STATION_QR_TOKEN_SOURCE = "station qr";

async function revokeStationQrTokens(orgId: string, address: string): Promise<void> {
  await meta
    .updateTable("api_tokens")
    .set({ revoked_at: new Date() })
    .where("org_id", "=", orgId)
    .where("source", "=", STATION_QR_TOKEN_SOURCE)
    .where("revoked_at", "is", null)
    .where(sql<boolean>`${stationQrScope(address)} = any(scopes)`)
    .execute();
}

/** Turn the QR on, or print a new one: a fresh key, and every phone that
 *  claimed the old one stops working. Null for an address that cannot be a
 *  station. The key is returned once, for the label; only its hash is kept. */
export async function rotateStationQr(p: { orgId: string; userId: string; address: string }): Promise<{ key: string } | null> {
  if (!isStationAddress(p.address)) return null;
  const key = randomBytes(24).toString("base64url");
  await revokeStationQrTokens(p.orgId, p.address);
  await meta
    .insertInto("station_qr_keys")
    .values({ org_id: p.orgId, address: p.address, key_hash: sha(key), enabled_by: p.userId })
    .onConflict((oc) => oc.columns(["org_id", "address"]).doUpdateSet({ key_hash: sha(key), enabled_by: p.userId, created_at: new Date() }))
    .execute();
  return { key };
}

/** Turn the QR off: the key is gone and so is every phone it let in. */
export async function disableStationQr(orgId: string, address: string): Promise<void> {
  await meta.deleteFrom("station_qr_keys").where("org_id", "=", orgId).where("address", "=", address).execute();
  await revokeStationQrTokens(orgId, address);
}

/** Whether the station's QR is on, and since when (the label's age). */
export async function stationQrState(orgId: string, address: string): Promise<{ enabled: boolean; printed_at: string | null; phones: number }> {
  const row = await meta.selectFrom("station_qr_keys").select(["created_at"]).where("org_id", "=", orgId).where("address", "=", address).executeTakeFirst();
  const phones = await meta
    .selectFrom("api_tokens")
    .select((eb) => eb.fn.countAll<string>().as("n"))
    .where("org_id", "=", orgId)
    .where("source", "=", STATION_QR_TOKEN_SOURCE)
    .where("revoked_at", "is", null)
    .where(sql<boolean>`${stationQrScope(address)} = any(scopes)`)
    .executeTakeFirst();
  return { enabled: !!row, printed_at: row ? row.created_at.toISOString() : null, phones: Number(phones?.n ?? 0) };
}

export type StationQrClaim = { ok: true; token: string; slug: string; address: string; label: string } | { ok: false };

/** A phone opened the label: the key buys a token for that one station, if
 *  the QR is still on, the key is the current one, and whoever turned it on
 *  is still an owner or admin. Every refusal looks the same. */
export async function claimStationQr(p: { slug?: unknown; address?: unknown; key?: unknown }): Promise<StationQrClaim> {
  if (typeof p.slug !== "string" || typeof p.address !== "string" || typeof p.key !== "string" || p.key.length < 20 || p.key.length > 100) return { ok: false };
  if (!isStationAddress(p.address)) return { ok: false };
  const row = await meta
    .selectFrom("station_qr_keys as k")
    .innerJoin("orgs as o", "o.id", "k.org_id")
    .innerJoin("org_memberships as m", (j) => j.onRef("m.org_id", "=", "k.org_id").onRef("m.user_id", "=", "k.enabled_by"))
    .innerJoin("users as u", "u.id", "k.enabled_by")
    .select(["k.org_id", "k.key_hash", "k.enabled_by", "o.slug", "m.role", "u.active"])
    .where("o.slug", "=", p.slug)
    .where("k.address", "=", p.address)
    .executeTakeFirst();
  if (!row) return { ok: false };
  const given = Buffer.from(sha(p.key), "hex");
  const kept = Buffer.from(row.key_hash, "hex");
  if (given.length !== kept.length || !timingSafeEqual(given, kept)) return { ok: false };
  if (!row.active || !roleSatisfies(row.role, ["owner", "admin"])) return { ok: false };
  const label = stationLabelOf(p.address);
  const { plaintext, hash, tokenPrefix } = mintTokenString();
  await meta
    .insertInto("api_tokens")
    .values({
      user_id: row.enabled_by,
      name: stationQrName(label),
      token_hash: hash,
      token_prefix: tokenPrefix,
      expires_at: null,
      scopes: [stationQrScope(p.address)],
      source: STATION_QR_TOKEN_SOURCE,
      meta: { kind: "station-qr", address: p.address, label },
      org_id: row.org_id,
      access: STATION_TOKEN_ACCESS,
    })
    .execute();
  return { ok: true, token: plaintext, slug: row.slug, address: p.address, label };
}
