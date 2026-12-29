// Handing a stored secret to something outside Cobblr (#10043).
//
// The owner registers a recipient: a name and an X25519 public key, in the
// app. An assistant (or a script's token) may ASK, naming secrets by reference
// and saying why. The owner is sent one notice with Approve and Decline. On
// approval the values are encrypted to the recipient's key and held for ten
// minutes; the asker reads that encrypted text once. Nothing here returns,
// logs, stores or says a plain value, and nothing that fails repeats what a
// library said about one.
//
// Off until an owner switches it on. Every read and write is held to one
// workspace.

import {
  HANDOFF_APPROVE_ACTION,
  HANDOFF_ASK_TTL_MS,
  HANDOFF_COLLECT_TTL_MS,
  HANDOFF_DECLINE_ACTION,
  HANDOFF_DECLINED_QUIET_MS,
  HANDOFF_ITEMS_MAX,
  HANDOFF_PATH,
  HANDOFF_REASON_MAX,
  HANDOFF_SUBJECT,
  HANDOFF_WAITING_MAX,
  type HandoffAsk,
  type HandoffRecipient,
  type HandoffState,
} from "@cobblr/platform-contract/secret-handoff";
import { isAPersonsOwnAnswer } from "@cobblr/platform-contract/person-door";
import { platform } from "@cobblr/platform-contract";
import { meta } from "../db/meta.js";
import { currentNoticePress } from "../lib/request-context.js";
import { ownProofRefusal } from "../auth/own-proof.js";
import * as activity from "./activity.js";
import { dispatch } from "./notifications.js";
import { fingerprintOf, parseRecipientKey, seal, valueMac } from "./secret-handoff-seal.js";
import { realSources, type HandoffSources } from "./secret-handoff-sources.js";
import { revokeUncollectedRequestedTokens } from "./requested-token-lifetime.js";
import { REQUESTED_TOKEN_SOURCE } from "@cobblr/platform-contract/person-settings";
import { sql } from "kysely";

export const HANDOFF_EVENT = "platform.secret_handoff.requested";

export type Refused = { ok: false; code: string; message: string };
const refuse = (code: string, message: string): Refused => ({ ok: false, code, message });

const OFF = "Handing a secret over is switched off here. The workspace owner can switch it on under Configuration, Secret hand-off.";
const ASK_FOR_IT = " You can ask them: platform:request-setting-change with settings secret-recipient, recipient (a name) and public_key (the recipient's X25519 key). They approve it from the notification.";
const OWNER_ONLY = "Only the workspace owner can do this, signed in yourself.";
const GONE = "That request is not here any more.";

export interface HandoffDeps {
  now: () => Date;
  /** Is this the person's own signed-in answer? */
  person: () => Promise<boolean>;
  sources: HandoffSources;
}

export const realHandoffDeps: HandoffDeps = {
  now: () => new Date(),
  person: () => isAPersonsOwnAnswer({}),
  sources: realSources,
};

/** How the person proves it is them: their password, or a sign-in this recent. */
export interface Proof {
  password?: string | null;
  /** When the person's own session was signed in (seconds). Null for anything
   *  that is not the person's own sign-in: a token, an app, a borrowed view. */
  signedInAt?: number | null;
}

async function roleOf(orgId: string, userId: string): Promise<string | null> {
  const m = await meta.selectFrom("org_memberships").select("role").where("org_id", "=", orgId).where("user_id", "=", userId).executeTakeFirst();
  return m?.role ?? null;
}

/** The person themself, an owner of this workspace. */
async function ownerAnswer(orgId: string, userId: string, deps: HandoffDeps): Promise<Refused | null> {
  if (!(await deps.person())) return refuse("needs_a_person", "Only you can answer this, in the app. An assistant cannot approve, add or switch on anything here.");
  // role-gate: exact: handing a secret out of the server is the owner's alone, never an admin's.
  if ((await roleOf(orgId, userId)) !== "owner") return refuse("owner_only", OWNER_ONLY);
  return null;
}

export async function handoffProofRefusal(userId: string, proof: Proof, now: Date): Promise<Refused | null> {
  const user = await meta.selectFrom("users").select("must_reset_password").where("id", "=", userId).executeTakeFirst();
  if (!user || user.must_reset_password) return refuse("set_a_password", "Set your own password first, then try again.");
  const no = await ownProofRefusal({ id: userId, signed_in_at: proof.signedInAt }, proof.password ?? undefined, now);
  if (!no) return null;
  // The button on a notice has no password field: say where there is one.
  return refuse(no.code, no.code === "password_needed" ? "Confirm with your password under Configuration, Secret hand-off." : no.message);
}

export async function isOn(orgId: string): Promise<boolean> {
  return !!(await meta.selectFrom("secret_handoff_switch").select("org_id").where("org_id", "=", orgId).executeTakeFirst());
}

async function log(orgId: string, userId: string, action: string, id: string, diff: Record<string, unknown>): Promise<void> {
  await activity
    .log({ orgId, userId, action, ref: { module: null, entityType: HANDOFF_SUBJECT, entityId: id }, diff })
    .catch((err: Error) => console.warn(`[secret-handoff] could not log ${action}: ${err.message}`));
}

/** What an assistant's ask to add a recipient holds: the exact name and key the
 *  owner is shown, and whether saying yes also switches the hand-off on. Only
 *  the owner's answer adds it (assistant-setting-requests.ts). */
export async function preparedRecipient(
  orgId: string,
  input: { recipient?: unknown; public_key?: unknown },
): Promise<{ ok: true; args: { name: string; public_key: string; fingerprint: string; switch_on: boolean }; subject: string } | Refused> {
  const name = oneLine(input.recipient, 61);
  if (!name || name.length > 60) return refuse("name_needed", "Say who is to receive, in recipient: a name of up to 60 characters.");
  const key = await parseRecipientKey(input.public_key);
  if (!key.ok) return refuse("bad_key", key.message);
  const taken = (await meta.selectFrom("secret_recipients").select(["name", "fingerprint"]).where("org_id", "=", orgId).execute()).find((r) => r.name.toLowerCase() === name.toLowerCase());
  if (taken && taken.fingerprint !== key.fingerprint) return refuse("name_taken", "There is already a recipient with that name and another key. The owner removes it first: a key is never changed in place.");
  return { ok: true, args: { name, public_key: key.key, fingerprint: key.fingerprint, switch_on: !(await isOn(orgId)) }, subject: `${name.toLowerCase()} ${key.fingerprint}` };
}

export async function recipientIsThere(orgId: string, args: Record<string, unknown> | null): Promise<boolean> {
  const name = String(args?.name ?? "").toLowerCase();
  const rows = await meta.selectFrom("secret_recipients").select(["name", "fingerprint"]).where("org_id", "=", orgId).execute();
  return (await isOn(orgId)) && rows.some((r) => r.name.toLowerCase() === name && r.fingerprint === args?.fingerprint);
}

// ── the owner's own settings ─────────────────────────────────────────────

export async function setSwitch(orgId: string, userId: string, on: boolean, proof: Proof, deps: HandoffDeps = realHandoffDeps): Promise<{ ok: true } | Refused> {
  const no = (await ownerAnswer(orgId, userId, deps)) ?? (on ? await handoffProofRefusal(userId, proof, deps.now()) : null);
  if (no) return no;
  if (on) {
    await meta.insertInto("secret_handoff_switch").values({ org_id: orgId, enabled_by: userId }).onConflict((oc) => oc.column("org_id").doNothing()).execute();
  } else {
    await meta.deleteFrom("secret_handoff_switch").where("org_id", "=", orgId).execute();
    // Nothing outlives the switch: no ask, no approval, and no recipient a
    // later switch-on would trust unseen. The asks go with their recipients.
    await meta.deleteFrom("secret_recipients").where("org_id", "=", orgId).execute();
    await revokeUncollectedRequestedTokens(orgId, deps.now());
  }
  await log(orgId, userId, on ? "secret_handoff_switched_on" : "secret_handoff_switched_off", orgId, {});
  return { ok: true };
}

export async function addRecipient(
  orgId: string,
  userId: string,
  input: { name?: unknown; public_key?: unknown },
  proof: Proof,
  deps: HandoffDeps = realHandoffDeps,
): Promise<{ ok: true; id: string; fingerprint: string } | Refused> {
  const no = (await ownerAnswer(orgId, userId, deps)) ?? (await handoffProofRefusal(userId, proof, deps.now()));
  if (no) return no;
  if (!(await isOn(orgId))) return refuse("switched_off", OFF);
  const name = oneLine(input.name, 61);
  if (!name || name.length > 60) return refuse("name_needed", "Give the recipient a name of up to 60 characters.");
  const key = await parseRecipientKey(input.public_key);
  if (!key.ok) return refuse("bad_key", key.message);
  const made = await meta
    .insertInto("secret_recipients")
    .values({ org_id: orgId, name, public_key: key.key, fingerprint: key.fingerprint, created_by: userId })
    .onConflict((oc) => oc.doNothing())
    .returning("id")
    .executeTakeFirst();
  if (!made) return refuse("name_taken", "There is already a recipient with that name. Remove it first: a key is never changed in place.");
  await log(orgId, userId, "secret_recipient_added", made.id, { recipient: name, key_fingerprint: key.fingerprint });
  return { ok: true, id: made.id, fingerprint: key.fingerprint };
}

export async function removeRecipient(orgId: string, userId: string, id: string, deps: HandoffDeps = realHandoffDeps): Promise<{ ok: true } | Refused> {
  const no = await ownerAnswer(orgId, userId, deps);
  if (no) return no;
  const gone = await meta.deleteFrom("secret_recipients").where("org_id", "=", orgId).where("id", "=", id).returning(["name", "fingerprint"]).executeTakeFirst();
  if (!gone) return refuse("not_found", "That recipient is not here any more.");
  await revokeUncollectedRequestedTokens(orgId, deps.now());
  await log(orgId, userId, "secret_recipient_removed", id, { recipient: gone.name, key_fingerprint: gone.fingerprint });
  return { ok: true };
}

// ── asking ───────────────────────────────────────────────────────────────

/** One secret in an ask. `mac` is set when its value was sealed. */
export interface Item {
  ref: string;
  /** What holds it: a record of some kind, a connection, a machine connection. */
  what: string;
  thing: string;
  label: string;
  mac?: string;
}

const itemsOf = (v: unknown): Item[] => (typeof v === "string" ? JSON.parse(v) : v) as Item[];
const said = (i: Item) => `${i.label} of ${i.thing} (${i.what})`;
/** Every name shown to the owner goes through here: one line, nothing that
 *  hides or reorders text. */
const oneLine = (v: unknown, max: number) => (typeof v === "string" ? v.replace(/[\p{Cc}\p{Cf}\s]+/gu, " ").trim().slice(0, max) : "");
const NAME_MAX = 120;
function whatOf(ref: string): string {
  const parts = ref.split(":");
  if (parts[0] === "connection") return "a connection";
  if (parts[0] === "machine") return "a machine connection";
  return `a ${oneLine(parts.slice(1, -2).at(-1), 60)} record`;
}

export interface Asker {
  orgId: string;
  userId: string;
  /** Which way in the request came (request-context.ts). */
  door: string;
  name: string;
}

export type Asked =
  | { ok: true; id: string; still_waiting: boolean; expires_at: string; message: string }
  | { ok: true; id: null; message: string; recipients: string[]; available: Array<{ ref: string; secret: string }> }
  | Refused;

async function askerRefusal(orgId: string, userId: string): Promise<Refused | null> {
  const role = await roleOf(orgId, userId);
  // role-gate: exact: only the people who already manage stored secrets may have one asked for in their name.
  return role === "owner" || role === "admin" ? null : refuse("not_allowed", "Only an owner or admin, or an assistant working for one, may ask for a secret to be handed over.");
}

export async function askForHandoff(asker: Asker, input: { recipient?: unknown; secrets?: unknown; reason?: unknown }, deps: HandoffDeps = realHandoffDeps): Promise<Asked> {
  const { orgId, userId } = asker;
  if (!(await isOn(orgId))) return refuse("switched_off", `${OFF}${ASK_FOR_IT}`);
  const no = await askerRefusal(orgId, userId);
  if (no) return no;
  const recipients = await meta.selectFrom("secret_recipients").selectAll().where("org_id", "=", orgId).orderBy("name").execute();
  const list = Array.isArray(input.secrets) ? input.secrets : typeof input.secrets === "string" ? input.secrets.split(/[,\n]+/) : [];
  const refs = [...new Set(list.map((v) => oneLine(v, 300)).filter(Boolean))].sort();
  if (!refs.length) {
    const available = (await deps.sources.list(orgId)).map((s) => ({ ref: s.ref, secret: `${s.label} of ${s.thing}` }));
    return {
      ok: true,
      id: null,
      recipients: recipients.map((r) => r.name),
      available,
      message: "Nothing was asked. Name the secrets by reference (a record's secret field is record:<kind>:<record id>:<field>), a recipient and the reason.",
    };
  }
  if (refs.length > HANDOFF_ITEMS_MAX) return refuse("too_many_secrets", `Ask for at most ${HANDOFF_ITEMS_MAX} secrets at once.`);
  const wanted = oneLine(input.recipient, 60).toLowerCase();
  const to = recipients.find((r) => r.name.toLowerCase() === wanted);
  if (!to) {
    return refuse("no_recipient", recipients.length ? `Name one of the recipients: ${recipients.map((r) => r.name).join(", ")}.` : `There is no recipient yet. The owner adds one under Configuration, Secret hand-off.${ASK_FOR_IT}`);
  }
  const reason = oneLine(input.reason, HANDOFF_REASON_MAX);
  if (!reason) return refuse("reason_needed", "Say why, in reason: the owner reads it before approving.");

  const owners = await meta.selectFrom("org_memberships").select("user_id").where("org_id", "=", orgId).where("role", "=", "owner").execute();
  const items: Item[] = [];
  const askedBy = oneLine(asker.name, 60) || "An assistant";
  const who = askedBy === "An assistant" ? askedBy : `An assistant calling itself “${askedBy}”`;
  for (const ref of refs) {
    let found: { thing: string; label: string } | null = null;
    for (const o of owners) {
      // Only the names leave this loop.
      const got = await deps.sources.open(orgId, ref, o.user_id).catch(() => null);
      if (got) {
        found = { thing: oneLine(got.thing, NAME_MAX), label: oneLine(got.label, NAME_MAX) };
        break;
      }
    }
    if (!found) return refuse("no_such_secret", `There is no secret to hand over at ${ref}. Send no secrets to list what can be asked for.`);
    items.push({ ref, what: whatOf(ref), ...found });
  }

  const now = deps.now();
  await lapse(orgId, now);
  const subject = refs.join("\n");
  const same = await meta
    .selectFrom("secret_handoffs")
    .select(["id", "expires_at"])
    .where("org_id", "=", orgId)
    .where("recipient_id", "=", to.id)
    .where("subject", "=", subject)
    .where("status", "=", "waiting")
    .execute();
  const open = same[0];
  if (open) return { ok: true, id: open.id, still_waiting: true, expires_at: new Date(open.expires_at).toISOString(), message: "That is already waiting for the owner." };
  // A no covers each secret it named: not to be had back by adding one, or by
  // naming another recipient.
  const declined = await meta.selectFrom("secret_handoffs").select("items").where("org_id", "=", orgId).where("status", "=", "declined").where("decided_at", ">", new Date(now.getTime() - HANDOFF_DECLINED_QUIET_MS)).execute();
  if (declined.some((r) => itemsOf(r.items).some((i) => refs.includes(i.ref)))) {
    return refuse("declined", "The owner declined this within the last day. Do not ask again unless they tell you to, after that.");
  }
  const waiting = await meta.selectFrom("secret_handoffs").select("id").where("org_id", "=", orgId).where("status", "=", "waiting").execute();
  if (waiting.length >= HANDOFF_WAITING_MAX) return refuse("too_many_waiting", "Several hand-offs already wait for the owner. Wait for an answer.");

  const expires = new Date(now.getTime() + HANDOFF_ASK_TTL_MS);
  const row = await meta
    .insertInto("secret_handoffs")
    .values({
      org_id: orgId,
      recipient_id: to.id,
      key_fingerprint: to.fingerprint,
      items: JSON.stringify(items),
      subject,
      reason,
      asked_by: userId,
      asker_door: asker.door,
      asker_name: askedBy,
      sealed: null,
      expires_at: expires,
      decided_at: null,
      decided_by: null,
      collect_by: null,
      collected_at: null,
    })
    .onConflict((oc) => oc.doNothing())
    .returning("id")
    .executeTakeFirst();
  if (!row) return refuse("try_again", "Another ask for the same secrets was being made. Ask again.");

  const message = `${who} asked to hand ${items.map(said).join(", ")} to ${to.name} (key ${to.fingerprint}). Its reason: “${reason}”`;
  for (const o of owners) {
    await dispatch({
      orgId,
      userId: o.user_id,
      eventType: HANDOFF_EVENT,
      entityType: HANDOFF_SUBJECT,
      entityId: row.id,
      message,
      priority: "high",
      link_url: HANDOFF_PATH,
      card: {
        heading: `Hand a secret to ${to.name}?`,
        body: `${message}\n\nApproving encrypts it to that key, to be read once within 10 minutes. The reason is the assistant's own words. It lapses in 30 minutes if unanswered.`,
      },
      actions: [
        { id: "approve", label: "Approve", action: HANDOFF_APPROVE_ACTION, args: { request_id: row.id }, style: "primary" },
        { id: "decline", label: "Decline", action: HANDOFF_DECLINE_ACTION, args: { request_id: row.id }, style: "secondary" },
      ],
    }).catch((err: Error) => console.warn(`[secret-handoff] could not tell an owner: ${err.message}`));
  }
  await log(orgId, userId, "secret_handoff_asked", row.id, { recipient: to.name, secrets: items.map(said), reason, asked_through: askedBy });
  return { ok: true, id: row.id, still_waiting: false, expires_at: expires.toISOString(), message: "The owner was asked. Nothing is handed over unless they approve; then collect it within 10 minutes." };
}

/** Lapse what ran out of time and wipe the encrypted text of anything no
 *  longer collectable. Cheap, and asked before every read. */
export async function lapse(orgId: string, now: Date): Promise<void> {
  await meta.updateTable("secret_handoffs").set({ status: "expired" }).where("org_id", "=", orgId).where("status", "=", "waiting").where("expires_at", "<=", now).execute();
  await meta.updateTable("secret_handoffs").set({ status: "lapsed", sealed: null }).where("org_id", "=", orgId).where("status", "=", "approved").where("collect_by", "<=", now).execute();
  await revokeUncollectedRequestedTokens(orgId, now);
}

// ── answering ────────────────────────────────────────────────────────────

async function waitingRow(orgId: string, id: string, now: Date) {
  if (!/^[0-9a-f-]{36}$/i.test(id)) return refuse("not_found", GONE);
  await lapse(orgId, now);
  const row = await meta.selectFrom("secret_handoffs").selectAll().where("org_id", "=", orgId).where("id", "=", id).executeTakeFirst();
  if (!row) return refuse("not_found", GONE);
  if (row.status === "expired") return refuse("expired", "That request ran out of time. Nothing was handed over.");
  if (row.status !== "waiting") return refuse("answered", "That was already answered. Nothing more was handed over.");
  return { ok: true as const, row };
}

export async function approveHandoff(orgId: string, userId: string, id: string, proof: Proof, deps: HandoffDeps = realHandoffDeps): Promise<{ ok: true; message: string } | Refused> {
  const notOwner = await ownerAnswer(orgId, userId, deps);
  if (notOwner) return notOwner;
  if (!(await isOn(orgId))) return refuse("switched_off", OFF);
  const now = deps.now();
  const got = await waitingRow(orgId, id, now);
  if (!got.ok) return got;
  const unproven = await handoffProofRefusal(userId, proof, now);
  if (unproven) return unproven;
  const row = got.row;
  const to = await meta.selectFrom("secret_recipients").selectAll().where("org_id", "=", orgId).where("id", "=", row.recipient_id).executeTakeFirst();
  // The key the owner was shown, and no other.
  if (!to || to.fingerprint !== row.key_fingerprint || fingerprintOf(to.public_key) !== row.key_fingerprint) {
    return refuse("key_changed", "The recipient's key is not the one this request named. Nothing was handed over.");
  }
  const items = itemsOf(row.items);
  let sealed: string;
  try {
    const secrets: Array<{ ref: string; thing: string; field: string; value: string }> = [];
    for (const item of items) {
      const opened = await deps.sources.open(orgId, item.ref, userId);
      if (!opened) return refuse("cannot_read", `${said(item)} is not there, or is held by another owner. Nothing was handed over.`);
      // What the owner read on the card is what leaves.
      if (oneLine(opened.thing, NAME_MAX) !== item.thing || oneLine(opened.label, NAME_MAX) !== item.label) {
        return refuse("renamed", `${said(item)} has been renamed since it was asked for. Nothing was handed over. It can be asked for again once this request lapses.`);
      }
      item.mac = valueMac(orgId, opened.value);
      secrets.push({ ref: item.ref, thing: opened.thing, field: opened.label, value: opened.value });
    }
    sealed = await seal(to.public_key, JSON.stringify({ request_id: row.id, secrets }));
  } catch {
    // Whatever failed had a value in its hands: its words are not repeated.
    return refuse("cannot_read", "A secret could not be read or encrypted. Nothing was handed over.");
  }
  const won = await meta
    .updateTable("secret_handoffs")
    .set({ status: "approved", sealed, items: JSON.stringify(items), decided_at: now, decided_by: userId, collect_by: new Date(now.getTime() + HANDOFF_COLLECT_TTL_MS) })
    .where("org_id", "=", orgId)
    .where("id", "=", id)
    .where("status", "=", "waiting")
    .returning("id")
    .executeTakeFirst();
  if (!won) return refuse("answered", "That was already answered. Nothing more was handed over.");
  await log(orgId, userId, "secret_handoff_approved", id, { recipient: to.name, key_fingerprint: to.fingerprint, secrets: items.map(said), approved_by: userId });
  return { ok: true, message: `Approved. ${to.name} can collect it once, within 10 minutes.` };
}

/** Is this action running from the button on this request's own notice? */
export async function pressedOnItsNotice(orgId: string, requestId: string): Promise<boolean> {
  const notificationId = currentNoticePress();
  if (!notificationId) return false;
  const n = await meta.selectFrom("notifications").select(["org_id", "event_type", "entity_type", "entity_id"]).where("id", "=", notificationId).executeTakeFirst();
  return n?.org_id === orgId && n.event_type === HANDOFF_EVENT && n.entity_type === HANDOFF_SUBJECT && n.entity_id === requestId;
}

export async function declineHandoff(orgId: string, userId: string, id: string, deps: HandoffDeps = realHandoffDeps): Promise<{ ok: true; message: string } | Refused> {
  const notOwner = await ownerAnswer(orgId, userId, deps);
  if (notOwner) return notOwner;
  const now = deps.now();
  const got = await waitingRow(orgId, id, now);
  if (!got.ok) return got;
  const won = await meta
    .updateTable("secret_handoffs")
    .set({ status: "declined", decided_at: now, decided_by: userId })
    .where("org_id", "=", orgId)
    .where("id", "=", id)
    .where("status", "=", "waiting")
    .returning("id")
    .executeTakeFirst();
  if (!won) return refuse("answered", "That was already answered.");
  await log(orgId, userId, "secret_handoff_declined", id, { secrets: itemsOf(got.row.items).map(said) });
  return { ok: true, message: "Declined. Nothing was handed over." };
}

// ── collecting ───────────────────────────────────────────────────────────

export type Collected =
  | { ok: true; status: "approved"; encrypted: string }
  | { ok: true; status: "waiting" | "declined" | "expired" | "lapsed" | "collected"; encrypted: null; message: string }
  | Refused;

const NOT_READY = {
  waiting: "The owner has not answered yet.",
  declined: "The owner declined. Nothing is handed over.",
  expired: "The ask ran out of time unanswered.",
  lapsed: "The ten minutes to collect it passed.",
  collected: "It was already collected. It can be read once.",
} as const;

/** The encrypted text, once, to whoever asked and nobody else. */
export async function collectHandoff(asker: Omit<Asker, "name">, id: string, deps: HandoffDeps = realHandoffDeps): Promise<Collected> {
  const { orgId, userId, door } = asker;
  if (!(await isOn(orgId))) return refuse("switched_off", OFF);
  const no = await askerRefusal(orgId, userId);
  if (no) return no;
  if (!/^[0-9a-f-]{36}$/i.test(id)) return refuse("not_found", GONE);
  const now = deps.now();
  await lapse(orgId, now);
  const row = await meta.selectFrom("secret_handoffs").selectAll().where("org_id", "=", orgId).where("id", "=", id).executeTakeFirst();
  if (!row || row.asked_by !== userId || row.asker_door !== door) return refuse("not_found", GONE);
  if (row.status !== "approved" || !row.sealed) {
    const status = row.status === "approved" ? "collected" : row.status;
    return { ok: true, status, encrypted: null, message: NOT_READY[status] };
  }
  // Claimed and wiped in one step: of two reads at once, one gets it.
  const collected = await sql<{ id: string }>`
    with claimed as (
      update secret_handoffs set status = 'collected', sealed = null, collected_at = ${now}
      where org_id = ${orgId} and id = ${id} and status = 'approved' and collect_by > ${now}
      returning id
    ), delivered as (
      update api_tokens set meta = jsonb_set(meta, '{collected_at}', to_jsonb(${now.toISOString()}::text))
      where org_id = ${orgId} and source = ${REQUESTED_TOKEN_SOURCE} and revoked_at is null
        and meta->>'handoff_id' in (select id::text from claimed)
      returning id
    ) select id from claimed`.execute(meta);
  const won = collected.rows[0];
  if (!won) return { ok: true, status: "collected", encrypted: null, message: NOT_READY.collected };
  await log(orgId, userId, "secret_handoff_collected", id, { secrets: itemsOf(row.items).map(said), asked_through: row.asker_name });
  return { ok: true, status: "approved", encrypted: row.sealed };
}

// ── what the owner sees ──────────────────────────────────────────────────

/** What a recipient holds that is no longer what is stored here. A secret that
 *  cannot be read right now is not called old. */
async function oldCopies(orgId: string, rows: Array<{ items: unknown; decided_by: string | null }>, deps: HandoffDeps): Promise<string[]> {
  const latest = new Map<string, { item: Item; owner: string }>();
  for (const row of rows) {
    for (const item of itemsOf(row.items)) if (item.mac && row.decided_by && !latest.has(item.ref)) latest.set(item.ref, { item, owner: row.decided_by });
  }
  const old: string[] = [];
  for (const { item, owner } of latest.values()) {
    try {
      const now = await deps.sources.open(orgId, item.ref, owner);
      if (!now || valueMac(orgId, now.value) !== item.mac) old.push(said(item));
    } catch (err) {
      const status = (err as { status?: number }).status;
      if (status === 404) old.push(said(item));
    }
  }
  return old;
}

export async function handoffState(orgId: string, userId: string, deps: HandoffDeps = realHandoffDeps): Promise<({ ok: true } & HandoffState) | Refused> {
  const no = await ownerAnswer(orgId, userId, deps);
  if (no) return no;
  await lapse(orgId, deps.now());
  const [on, user, recipients, rows] = await Promise.all([
    isOn(orgId),
    meta.selectFrom("users").select("password_hash").where("id", "=", userId).executeTakeFirstOrThrow(),
    meta.selectFrom("secret_recipients").selectAll().where("org_id", "=", orgId).orderBy("name").execute(),
    meta.selectFrom("secret_handoffs").selectAll().where("org_id", "=", orgId).orderBy("created_at", "desc").limit(200).execute(),
  ]);
  const out: HandoffRecipient[] = [];
  for (const r of recipients) {
    const had = rows.filter((h) => h.recipient_id === r.id && h.status === "collected");
    had.sort((a, b) => new Date(b.collected_at!).getTime() - new Date(a.collected_at!).getTime());
    out.push({
      id: r.id,
      name: r.name,
      fingerprint: r.fingerprint,
      created_at: new Date(r.created_at).toISOString(),
      old_copies: await oldCopies(orgId, had, deps),
      last_handed_at: had[0]?.collected_at ? new Date(had[0].collected_at).toISOString() : null,
    });
  }
  const asks: HandoffAsk[] = rows.slice(0, 20).map((h) => ({
    id: h.id,
    recipient: recipients.find((r) => r.id === h.recipient_id)?.name ?? "",
    fingerprint: h.key_fingerprint,
    secrets: itemsOf(h.items).map(said),
    reason: h.reason,
    assistant: h.asker_name,
    status: h.status,
    expires_at: new Date(h.expires_at).toISOString(),
  }));
  return { ok: true, enabled: on, recipients: out, asks, has_password: !!user.password_hash };
}

export function registerSecretHandoffSweep(): void {
  // SAYS-WHY: closes hand-offs at the shown deadline and revokes tokens whose encrypted delivery was never collected.
  platform().sweeps.register({
    name: "platform.secret-handoffs",
    everyMs: 60_000,
    drainMs: 60_000,
    candidates: async (ids) => {
      const now = new Date();
      const rows = await meta.selectFrom("secret_handoffs").select("org_id").where((eb) => eb.or([
        eb.and([eb("status", "=", "waiting"), eb("expires_at", "<=", now)]),
        eb.and([eb("status", "=", "approved"), eb("collect_by", "<=", now)]),
      ])).execute();
      return ids.filter((id) => rows.some((row) => row.org_id === id));
    },
    visit: async ({ orgId, now }) => {
      await lapse(orgId, now);
    },
  });
}
