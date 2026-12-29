import { randomUUID } from "node:crypto";
import { z } from "zod";
import { isAPersonsOwnAnswer } from "@cobblr/platform-contract/person-door";
import { readableNameField } from "@cobblr/platform-contract/readable-text";
import { HANDOFF_COLLECT_TTL_MS } from "@cobblr/platform-contract/secret-handoff";
import { REQUESTED_TOKEN_SOURCE, type RequestedTokenProvenance } from "@cobblr/platform-contract/person-settings";
import { meta } from "../db/meta.js";
import { mintTokenString } from "../auth/api-tokens.js";
import { fingerprintOf, seal } from "./secret-handoff-seal.js";
import { sanitizeScopes, scopesHeldToWorkspace, slicerKeyRefusal } from "../auth/scopes.js";

export function requestedTokenTermsRefusal(args: { name?: unknown; access?: unknown; scopes?: unknown; expires_at?: unknown }): string | null {
  const name = readableNameField(120).safeParse(args.name);
  if (!name.success || name.data !== args.name) return "Give the token a readable name of at most 120 characters, without leading or trailing spaces.";
  if (!z.string().datetime().safeParse(args.expires_at).success) return "Give a valid ISO expiry for the token.";
  if (args.scopes !== undefined && (!Array.isArray(args.scopes) || args.scopes.length > 20 || args.scopes.some((scope: unknown) => typeof scope !== "string"))) return "Give an array of at most twenty exact capability scopes.";
  const scopes = (args.scopes ?? []) as string[];
  if (scopes.length) {
    if (args.access || sanitizeScopes(scopes).length !== new Set(scopes).size || !scopesHeldToWorkspace(scopes) || slicerKeyRefusal(scopes)) return "Use exact workspace-bound capability scopes on their own. Account and operator scopes cannot be requested here.";
  } else if (!["look", "change", "full"].includes(String(args.access))) return "Give an access level, or exact workspace-bound capability scopes.";
  return null;
}

export interface TokenRecipient { id: string; name: string; fingerprint: string; public_key: string }
export async function registeredTokenRecipient(orgId: string, name: string): Promise<TokenRecipient | null> {
  if (!await meta.selectFrom("secret_handoff_switch").select("org_id").where("org_id", "=", orgId).executeTakeFirst()) return null;
  const recipients = await meta.selectFrom("secret_recipients").select(["id", "name", "fingerprint", "public_key"]).where("org_id", "=", orgId).execute();
  const recipient = recipients.find((r) => r.name.toLowerCase() === name.toLowerCase());
  return recipient && fingerprintOf(recipient.public_key) === recipient.fingerprint ? recipient : null;
}

export async function makeTokenForRecipient(
  orgId: string,
  userId: string,
  args: { name: string; access: string | null; scopes: string[]; expires_at: Date; reason: string },
  recipient: TokenRecipient,
  provenance: RequestedTokenProvenance,
  now: Date,
): Promise<{ id: string; recipient: string; collect_by: string } | null> {
  if (!(await isAPersonsOwnAnswer({}))) return null;
  if (requestedTokenTermsRefusal({ ...args, access: args.access ?? undefined, expires_at: args.expires_at.toISOString() })) return null;
  const tokenId = randomUUID();
  const handoffId = randomUUID();
  const collectBy = new Date(Math.min(now.getTime() + HANDOFF_COLLECT_TTL_MS, args.expires_at.getTime()));
  if (collectBy <= now) return null;
  const minted = mintTokenString();
  const item = { ref: `api-token:${tokenId}`, what: "an API token", thing: args.name, label: "API token" };
  const sealed = await seal(recipient.public_key, JSON.stringify({ request_id: handoffId, secrets: [{ ref: item.ref, thing: args.name, field: item.label, value: minted.plaintext }] }));
  const made = await meta.transaction().execute(async (trx) => {
    const member = await trx.selectFrom("org_memberships").select("role").where("org_id", "=", orgId).where("user_id", "=", userId).forUpdate().executeTakeFirst();
    // role-gate: exact: only the workspace owner creates a credential for an approved recipient.
    if (member?.role !== "owner") return false;
    const on = await trx.selectFrom("secret_handoff_switch").select("org_id").where("org_id", "=", orgId).forUpdate().executeTakeFirst();
    if (!on) return false;
    const current = await trx.selectFrom("secret_recipients").select(["name", "fingerprint", "public_key"]).where("org_id", "=", orgId).where("id", "=", recipient.id).forUpdate().executeTakeFirst();
    if (!current || current.name !== recipient.name || current.fingerprint !== recipient.fingerprint || current.public_key !== recipient.public_key) return false;
    await trx.insertInto("secret_handoffs").values({
      id: handoffId, org_id: orgId, recipient_id: recipient.id, key_fingerprint: recipient.fingerprint,
      items: JSON.stringify([item]), subject: item.ref, reason: args.reason,
      asked_by: provenance.asker_user_id, asker_door: provenance.asker_door, asker_name: provenance.asked_by,
      status: "approved", sealed, expires_at: collectBy, decided_at: now, decided_by: userId,
      collect_by: collectBy, collected_at: null,
    }).execute();
    await trx.insertInto("api_tokens").values({
      id: tokenId, user_id: userId, org_id: orgId, name: args.name, token_hash: minted.hash, token_prefix: minted.tokenPrefix,
      expires_at: args.expires_at, access: args.access, scopes: args.scopes.length ? args.scopes : null,
      source: REQUESTED_TOKEN_SOURCE,
      // jsonb-object-ok: immutable provenance for this one approved credential.
      meta: JSON.stringify({ ...provenance, recipient: recipient.name, handoff_id: handoffId, collect_by: collectBy.toISOString() }),
      last_used_at: null, revoked_at: null, grant_id: null, parent_token_id: null,
    }).execute();
    return true;
  });
  return made ? { id: handoffId, recipient: recipient.name, collect_by: collectBy.toISOString() } : null;
}
