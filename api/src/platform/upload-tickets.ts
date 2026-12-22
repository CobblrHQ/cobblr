// A single-use address an assistant can send a file to (#9972).
//
// A picture an assistant sends through `core-files:upload-photo` rides inside
// the model's context as base64, tens of thousands of tokens for one photo. An
// upload address takes the bytes outside the model: the assistant asks for one,
// then a tool (curl, a script) PUTs the file there. The address is scoped to
// ONE person in ONE workspace, takes one file of at most MAX bytes, and expires
// in minutes. Only a hash of its secret is stored. Redeeming it runs the same
// action a call with the bytes would (`core-files:upload-photo`: the plan, the
// room, the sniffing, the Undo), as the person who asked, never anyone else.

import { createHash, randomBytes } from "node:crypto";
import { publicBaseUrl } from "@cobblr/platform-contract/public-url";
import { meta } from "../db/meta.js";
import { invoke } from "./actions.js";

export const UPLOAD_TICKET_MINUTES = 10;
export const UPLOAD_TICKET_MAX_BYTES = 8 * 1024 * 1024;
export const UPLOAD_TICKET_PATH = "/api/v1/upload-tickets";

const hash = (token: string) => createHash("sha256").update(token).digest("hex");

export async function mintUploadTicket(a: { orgId: string; userId: string | null; filename?: string; now?: Date }) {
  const token = randomBytes(24).toString("base64url");
  const now = a.now ?? new Date();
  const expires = new Date(now.getTime() + UPLOAD_TICKET_MINUTES * 60_000);
  await meta.deleteFrom("upload_tickets").where("expires_at", "<", new Date(now.getTime() - 24 * 3_600_000)).execute().catch(() => undefined);
  // check-then-insert: the token is fresh random 192 bits, so the insert cannot collide with any row the pre-check reads.
  await meta
    .insertInto("upload_tickets")
    .values({ org_id: a.orgId, user_id: a.userId, token_hash: hash(token), filename: (a.filename ?? "").slice(0, 120), max_bytes: UPLOAD_TICKET_MAX_BYTES, expires_at: expires })
    .execute();
  const path = `${UPLOAD_TICKET_PATH}/${token}`;
  return { path, url: `${publicBaseUrl()}${path}`, expires_at: expires.toISOString(), max_bytes: UPLOAD_TICKET_MAX_BYTES, minutes: UPLOAD_TICKET_MINUTES };
}

/** Is this address known, unused and unexpired? A read, not the claim: the route asks it BEFORE
 *  it reads a single byte of the body, so a guess or a spent address costs nothing. */
export async function checkUploadTicket(token: string, now: Date = new Date()): Promise<{ ok: true } | { ok: false; status: number; code: string; message: string }> {
  if (!/^[A-Za-z0-9_-]{20,80}$/.test(token)) return { ok: false, status: 404, code: "no_such_address", message: "That upload address is not valid." };
  const row = await meta.selectFrom("upload_tickets").select(["used_at", "expires_at"]).where("token_hash", "=", hash(token)).executeTakeFirst();
  if (!row) return { ok: false, status: 404, code: "no_such_address", message: "That upload address is not valid." };
  if (row.used_at) return { ok: false, status: 410, code: "address_used", message: "That upload address was already used. Ask for a new one." };
  if (new Date(row.expires_at).getTime() <= now.getTime()) return { ok: false, status: 410, code: "address_expired", message: "That upload address has expired. Ask for a new one." };
  return { ok: true };
}

export type Redeemed = { ok: true; status: 201; body: Record<string, unknown> } | { ok: false; status: number; code: string; message: string };

/** Spend the address on one file. The claim is one conditional UPDATE, so two
 *  sends race for it and exactly one wins; a refused send does not give it back
 *  (a wrong file is a new address, never a retry on the old). */
export async function redeemUploadTicket(token: string, bytes: Uint8Array, now: Date = new Date()): Promise<Redeemed> {
  if (!/^[A-Za-z0-9_-]{20,80}$/.test(token)) return { ok: false, status: 404, code: "no_such_address", message: "That upload address is not valid." };
  const claimed = await meta
    .updateTable("upload_tickets")
    .set({ used_at: now })
    .where("token_hash", "=", hash(token))
    .where("used_at", "is", null)
    .where("expires_at", ">", now)
    .returningAll()
    .executeTakeFirst();
  if (!claimed) {
    const known = await meta.selectFrom("upload_tickets").select(["used_at", "expires_at"]).where("token_hash", "=", hash(token)).executeTakeFirst();
    if (!known) return { ok: false, status: 404, code: "no_such_address", message: "That upload address is not valid." };
    return known.used_at
      ? { ok: false, status: 410, code: "address_used", message: "That upload address was already used. Ask for a new one." }
      : { ok: false, status: 410, code: "address_expired", message: "That upload address has expired. Ask for a new one." };
  }
  if (bytes.length === 0) return { ok: false, status: 400, code: "empty_upload", message: "Send the file's bytes as the body of the request." };
  if (bytes.length > claimed.max_bytes) return { ok: false, status: 413, code: "too_large", message: `The most that can be sent is ${claimed.max_bytes / 1048576} MB. Ask for a new address and send it smaller.` };
  const out = (await invoke("core-files:upload-photo", {
    orgId: claimed.org_id,
    userId: claimed.user_id ?? undefined,
    args: { image_base64: Buffer.from(bytes).toString("base64"), ...(claimed.filename ? { filename: claimed.filename } : {}) },
    event: { name: null, payload: {}, actor: { user_id: claimed.user_id ?? null, display_name: null, auth_method: "session" }, timestamp: now.toISOString(), trigger_type: "user-invoked" },
  } as never)) as { ok?: boolean; error?: string; summary?: string; data?: Record<string, unknown> };
  if (!out?.ok) return { ok: false, status: 422, code: "upload_refused", message: out?.error ?? "The file could not be stored." };
  return { ok: true, status: 201, body: { ok: true, summary: out.summary, ...(out.data ?? {}) } };
}
