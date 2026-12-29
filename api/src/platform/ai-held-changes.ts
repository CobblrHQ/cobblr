// A delete an assistant asks for waits for its person.
//
// In the in-app chat a delete is always a card the person confirms, because a
// record's own words (a name, a scanned note) must never be able to steer an
// unconfirmed delete. An assistant connected over MCP reads the same words,
// and a connector allowed to "change" deleted whatever it was asked to. Now
// every AI door (req.session.ai_door: the MCP server's token, the hosted
// endpoint with any token, a connector signed in with OAuth) has its DELETE
// held here instead of run: a row says what was asked, the person gets a card
// with Delete it / Keep it, and Delete it replays the request under the
// person's own session, once. A card pressed a day later deletes nothing.
//
// The hold sits in withTenant, the one middleware every workspace route
// passes, so a route added tomorrow is held the day it lands.

import type { Request, Response } from "express";
import { platform } from "@cobblr/platform-contract";
import { meta } from "../db/meta.js";
import { signSession } from "../auth/jwt.js";
import { dispatch } from "./notifications.js";
import { apiFetch, selfOrigin } from "@cobblr/platform-contract/self-api";
import { productName } from "./product-name.js";
import { HELD_CHANGE_TTL_MS } from "./ai-held-change-policy.js";
import { GATE_PROBE_HEADER, openGateProbe } from "../lib/gate-probe.js";
import { kindOfDeletePath } from "./kind-delete.js";
import { currentActor } from "../lib/request-context.js";
import { takeBackBlocker } from "./take-back.js";
import { itemNounFor } from "@cobblr/platform-contract/plural";
import { APPROVALS_PATH } from "@cobblr/platform-contract/assistant-settings";
import { announceNotificationChange } from "./notification-stream.js";
import { alreadyDecided } from "./request-closing.js";

export const CONFIRM_HELD_CHANGE_ACTION = "platform:confirm-held-change";
export const KEEP_HELD_CHANGE_ACTION = "platform:keep-held-change";
const EVENT = "platform.assistant.change_held";

/** The page that holds one held change's question, and says what became of it
 *  once it is answered, withdrawn or lapsed (#9995). A tap on the push opens it. */
export const heldChangePath = (id: string) => `${APPROVALS_PATH}/changes/${id}`;

/** The path under /api/v1/orgs/<slug>, or null for anything else. */
export function workspacePath(originalUrl: string, slug: string): string | null {
  const path = originalUrl.split("?")[0] ?? "";
  const prefix = `/api/v1/orgs/${slug}`;
  return path.startsWith(`${prefix}/`) ? path.slice(prefix.length) : null;
}

/** "the part “M3 bolt”", from the kind whose delete endpoint the path is, or
 *  a plain description when no kind claims it. */
export async function describeDelete(orgId: string, rel: string): Promise<string> {
  try {
    const hit = await kindOfDeletePath(orgId, rel);
    if (hit) {
      const k = hit.kind as typeof hit.kind & { display_name?: string | null };
      const rec = await platform().entities.lookup(orgId, k.id, hit.id).catch(() => null);
      // A named collection's display name is the COLLECTION ("3d printers"),
      // not what one thing in it is called (#9995): ask its own item noun.
      const declared = k.instance_name ? ((await platform().instances.configOf(orgId, k.instance_name).catch(() => null))?.item_noun as string | undefined) : undefined;
      const noun = k.instance_name ? itemNounFor({ itemNoun: declared, entityKind: k.id }).toLowerCase() : (k.display_name ?? k.id).toLowerCase();
      return rec?.title ? `the ${noun} “${rec.title}”` : `a ${noun}`;
    }
  } catch {
    /* the plain description below still says what was asked */
  }
  return `something in this workspace (${rel})`;
}

/** Hold this request for its person instead of running it. Answers 202 with
 *  what the assistant should tell them. */
export async function holdForAPerson(req: Request, res: Response): Promise<void> {
  const tenant = req.tenant!;
  const userId = req.session!.id;
  const rel = workspacePath(req.originalUrl, tenant.org.slug) ?? req.originalUrl;
  // Asked of the route first, as the person (gate-probe.ts): a delete their
  // role cannot make is refused now, in the route's own words, never sent
  // to them as "Delete it?" to fail when they press it (#7909).
  const asked = await askTheGate(tenant.org.slug, userId, req.method, rel);
  if (asked) {
    res.status(asked.status).json(asked.body);
    return;
  }
  const summary = await describeDelete(tenant.org.id, rel);
  // What the assistant made itself and nobody has touched needs no card: the
  // answer names the way to take it back, or why there is none (#10085).
  const mine = await takeBackHint(tenant.org.id, rel);
  if (mine.qualifies) {
    res.status(202).json({ held: true, take_back: mine.call, message: `Not deleted. You made ${summary} and nobody has touched it since, so take it back yourself, without asking: invoke_action platform:take-back-my-creation with ${JSON.stringify(mine.call)} and why.` });
    return;
  }
  // Asking twice for the same record keeps ONE card: the open one is reused,
  // and the assistant is told it is still waiting (#9996).
  // A request older than its day is over, and the table holds one waiting
  // request per person and path (ai_held_changes_one_waiting).
  await meta
    .updateTable("ai_held_changes")
    .set({ status: "expired", decided_at: new Date() })
    .where("org_id", "=", tenant.org.id).where("user_id", "=", userId).where("method", "=", req.method).where("path", "=", rel)
    .where("status", "=", "waiting").where("created_at", "<=", new Date(Date.now() - HELD_CHANGE_TTL_MS))
    .execute();
  const open = await openChangeFor(tenant.org.id, userId, req.method, rel);
  if (open) {
    const card = open.notification_id ? await meta.selectFrom("notifications").select(["id", "read_at"]).where("id", "=", open.notification_id).executeTakeFirst() : null;
    if (card && !card.read_at) {
      res.status(202).json({
        held: true,
        change_id: open.id,
        already_waiting: true,
        message: `Still waiting for you: deleting ${open.summary} needs your yes in ${productName()}. The card is already in your notifications; do not ask again.`,
      });
      return;
    }
    await sendCard(tenant.org.id, userId, open.id, open.summary);
    res.status(202).json({ held: true, change_id: open.id, already_waiting: true, message: `Still waiting for you: deleting ${open.summary} needs your yes in ${productName()}. The card is in your notifications.` });
    return;
  }
  const row = await meta
    .insertInto("ai_held_changes")
    .values({
      org_id: tenant.org.id,
      user_id: userId,
      method: req.method,
      path: rel,
      summary,
      door: req.session!.ai_door ?? "mcp",
      outcome: null,
      notification_id: null,
      decided_at: null,
    })
    .returning(["id"])
    .executeTakeFirstOrThrow()
    .catch(async (err: { code?: string }) => {
      // Two asks at once: the table lets one through (ai_held_changes_one_waiting).
      if (err?.code !== "23505") throw err;
      return null;
    });
  if (!row) {
    const winner = await openChangeFor(tenant.org.id, userId, req.method, rel);
    res.status(202).json({ held: true, change_id: winner?.id ?? null, already_waiting: true, message: `Still waiting for you: deleting ${summary} needs your yes in ${productName()}. The card is in your notifications; do not ask again.` });
    return;
  }
  await sendCard(tenant.org.id, userId, row.id, summary);
  res.status(202).json({
    held: true,
    change_id: row.id,
    message: `Waiting for you: deleting ${summary} needs your yes in ${productName()}. The card is in your notifications.${mine.why ? ` It could not be taken back without you: ${mine.why}.` : ""}`,
  });
}

async function takeBackHint(orgId: string, rel: string): Promise<{ qualifies: boolean; why?: string; call?: { kind: string; ids: string } }> {
  const hit = await kindOfDeletePath(orgId, rel).catch(() => null);
  const tokenId = currentActor()?.apiTokenId ?? null;
  if (!hit || !tokenId) return { qualifies: false };
  const why = await takeBackBlocker(orgId, tokenId, hit.kind.id, hit.id);
  return why ? { qualifies: false, why } : { qualifies: true, call: { kind: hit.kind.id, ids: hit.id } };
}

/** The waiting, unexpired change this person already has for this request. */
async function openChangeFor(orgId: string, userId: string, method: string, path: string) {
  return meta
    .selectFrom("ai_held_changes")
    .select(["id", "summary", "notification_id"])
    .where("org_id", "=", orgId)
    .where("user_id", "=", userId)
    .where("method", "=", method)
    .where("path", "=", path)
    .where("status", "=", "waiting")
    .where("created_at", ">", new Date(Date.now() - HELD_CHANGE_TTL_MS))
    .orderBy("created_at", "asc")
    .executeTakeFirst();
}

/** The card that asks: its tap opens the change's own page, so a push opened
 *  from the lock screen lands on the question, never the dashboard. */
async function sendCard(orgId: string, userId: string, changeId: string, summary: string): Promise<void> {
  try {
    const sent = await dispatch({
      orgId,
      userId,
      eventType: EVENT,
      entityType: "ai_held_change",
      entityId: changeId,
      message: `An assistant asked to delete ${summary}. Delete it?`,
      priority: "high",
      link_url: heldChangePath(changeId),
      card: {
        heading: "An assistant wants to delete something",
        body: `It asked to delete ${summary}. Nothing is deleted unless you say so here.`,
      },
      actions: [
        { id: "delete", label: "Delete it", action: CONFIRM_HELD_CHANGE_ACTION, args: { change_id: changeId }, style: "danger" },
        { id: "keep", label: "Keep it", action: KEEP_HELD_CHANGE_ACTION, args: { change_id: changeId }, style: "secondary" },
      ],
    });
    if (sent.notificationId) {
      await meta.updateTable("ai_held_changes").set({ notification_id: sent.notificationId }).where("id", "=", changeId).execute();
    }
  } catch (err) {
    console.warn(`[held-change] could not send the card for ${changeId}: ${(err as Error).message}`);
  }
}

/** The route's own answer when it refused (or had nothing to do) before its
 *  gate, or null when the person gets past it and the hold goes ahead. A
 *  probe that could not be asked holds, as before. */
async function askTheGate(slug: string, userId: string, method: string, rel: string): Promise<{ status: number; body: unknown } | null> {
  const { mark, probe } = openGateProbe();
  try {
    const token = await signSession(userId);
    const r = await apiFetch(`${selfOrigin()}/api/v1/orgs/${slug}${rel}`, {
      method,
      headers: { authorization: `Bearer ${token}`, [GATE_PROBE_HEADER]: mark },
    });
    const body = await r.json().catch(() => ({}));
    if (probe.passed) return null;
    return { status: r.status, body };
  } catch (err) {
    console.warn(`[held-change] could not ask ${rel} first: ${(err as Error).message}`);
    return null;
  }
}

export type HeldOutcome = { ok: true; message: string } | { ok: false; message: string };

async function settleCard(notificationId: string | null, userId?: string): Promise<void> {
  if (!notificationId) return;
  await meta.updateTable("notifications").set({ read_at: new Date() }).where("id", "=", notificationId).where("read_at", "is", null).execute().catch(() => {});
  if (userId) announceNotificationChange(userId, { kind: "changed", id: notificationId });
}

/** Answering settles EVERY card for that record, not only the one pressed: a
 *  second ask made before this rule left a second waiting change and a second
 *  card, and the older one kept asking "Delete it?" about a record that was
 *  gone (#9996). Each is closed with the answer's own words and its card read. */
async function settleSiblings(row: { id: string; org_id: string; user_id: string; method: string; path: string }, outcome: string): Promise<void> {
  const others = await meta
    .updateTable("ai_held_changes")
    .set({ status: "expired", outcome, decided_at: new Date() })
    .where("org_id", "=", row.org_id)
    .where("user_id", "=", row.user_id)
    .where("method", "=", row.method)
    .where("path", "=", row.path)
    .where("status", "=", "waiting")
    .where("id", "!=", row.id)
    .returning(["notification_id"])
    .execute();
  for (const o of others) await settleCard(o.notification_id, row.user_id);
}

/** The decision a held change holds, in words, for a press on an old copy. */
function decisionOf(row: { status: string; summary: string; outcome: string | null; decided_at: Date | null }): string {
  switch (row.status) {
    case "kept": return alreadyDecided(`you kept ${row.summary}, so nothing was deleted`, row.decided_at);
    case "done": return alreadyDecided(row.outcome || `Deleted ${row.summary}`, row.decided_at);
    case "failed": return alreadyDecided(row.outcome || "The delete did not go through", row.decided_at);
    case "expired": return alreadyDecided(row.outcome || `That request lapsed unanswered, so nothing was deleted`, row.decided_at);
    default: return "That was already answered.";
  }
}

/** A waiting delete whose record is already gone (deleted another way) closes,
 *  and its card is read: nothing is left to ask. Returns whether it closed.
 *  A record that cannot be found out about leaves the card asking. */
export async function closeIfRecordGone(row: { id: string; org_id: string; user_id: string; status: string; method: string; path: string; summary: string; notification_id: string | null }): Promise<boolean> {
  if (row.status !== "waiting") return false;
  try {
    const hit = await kindOfDeletePath(row.org_id, row.path);
    if (!hit) return false;
    const rec = await platform().entities.lookup(row.org_id, hit.kind.id, hit.id);
    if (rec) return false;
  } catch {
    return false;
  }
  const outcome = `${row.summary[0]!.toUpperCase()}${row.summary.slice(1)} was already deleted another way. Nothing more to delete.`;
  const won = await meta.updateTable("ai_held_changes").set({ status: "expired", outcome, decided_at: new Date() }).where("id", "=", row.id).where("status", "=", "waiting").returning(["id"]).executeTakeFirst();
  if (!won) return false;
  await settleCard(row.notification_id, row.user_id);
  await settleSiblings(row, outcome);
  return true;
}

/** What one held change is now, for the page its notification opens. Only its
 *  own person reads it. */
export async function readHeldChange(orgId: string, userId: string, changeId: string) {
  if (!/^[0-9a-f-]{36}$/i.test(changeId)) return null;
  let row = await meta.selectFrom("ai_held_changes").selectAll().where("id", "=", changeId).where("org_id", "=", orgId).where("user_id", "=", userId).executeTakeFirst();
  if (!row) return null;
  if (await closeIfRecordGone(row)) row = (await meta.selectFrom("ai_held_changes").selectAll().where("id", "=", changeId).executeTakeFirst()) ?? row;
  const expiresAt = new Date(row.created_at).getTime() + HELD_CHANGE_TTL_MS;
  const lapsed = row.status === "waiting" && Date.now() > expiresAt;
  return {
    id: row.id,
    summary: row.summary,
    status: lapsed ? ("expired" as const) : row.status,
    says: lapsed
      ? "This request lapsed unanswered, so nothing was deleted. Ask the assistant again if you still want it."
      : row.status === "waiting"
        ? `An assistant asked to delete ${row.summary}. Nothing is deleted unless you say so here.`
        : row.status === "kept"
          ? `You kept ${row.summary}. Nothing was deleted.`
          : row.outcome ?? (row.status === "done" ? `Deleted ${row.summary}.` : "That request is over."),
    asked_at: new Date(row.created_at).toISOString(),
    decided_at: row.decided_at ? new Date(row.decided_at).toISOString() : null,
    expires_at: new Date(expiresAt).toISOString(),
  };
}

/** Claim a waiting change for its own person, once. Null when it is not
 *  theirs, not waiting, or too old (which it then records). */
/** The person the assistant was working for when it held this change. */
export async function heldChangeRequester(changeId: string): Promise<string | null> {
  if (!/^[0-9a-f-]{36}$/i.test(changeId)) return null;
  const row = await meta.selectFrom("ai_held_changes").select("user_id").where("id", "=", changeId).executeTakeFirst();
  return row?.user_id ?? null;
}

/** How long a Delete it may run before a press is taken for one that died:
 *  the replay takes seconds, and two at once would both delete. */
export const CONFIRM_STALE_MS = 2 * 60_000;

async function claim(changeId: string, userId: string, to: "done" | "kept") {
  const row = await meta.selectFrom("ai_held_changes").selectAll().where("id", "=", changeId).executeTakeFirst();
  if (!row) return { refusal: "That request is not here any more." } as const;
  if (row.user_id !== userId) return { refusal: "Only the person the assistant was working for can answer this." } as const;
  // A Delete it whose run died after its claim (a restart, a refused write)
  // left the change answered with no outcome, the card still asking, and
  // every press told it was already answered while nothing was deleted
  // (#9071). Pressed again once that run is surely over, it runs again.
  if (to === "done" && row.status === "done" && row.outcome == null && row.decided_at && Date.now() - new Date(row.decided_at).getTime() > CONFIRM_STALE_MS) {
    const retaken = await meta
      .updateTable("ai_held_changes")
      .set({ decided_at: new Date() })
      .where("id", "=", changeId)
      .where("status", "=", "done")
      .where("outcome", "is", null)
      // Still stale when written, so of two presses at once only the first
      // takes it (it moves decided_at to now). Not an equality on the read
      // value: the column keeps microseconds a JS Date does not, and an
      // equality never matched one Postgres stamped (#9077's set run).
      .where("decided_at", "<", new Date(Date.now() - CONFIRM_STALE_MS))
      .returningAll()
      .executeTakeFirst();
    if (retaken) return { row: retaken, retaken: true } as const;
  }
  if (row.status !== "waiting") return { refusal: decisionOf(row) } as const;
  if (await closeIfRecordGone(row)) {
    const after = await meta.selectFrom("ai_held_changes").selectAll().where("id", "=", changeId).executeTakeFirstOrThrow();
    return { refusal: decisionOf(after) } as const;
  }
  if (Date.now() - new Date(row.created_at).getTime() > HELD_CHANGE_TTL_MS) {
    await meta.updateTable("ai_held_changes").set({ status: "expired", decided_at: new Date() }).where("id", "=", changeId).where("status", "=", "waiting").execute();
    await settleCard(row.notification_id);
    return { refusal: "That request is more than a day old, so nothing was deleted. Ask again if you still want it." } as const;
  }
  const won = await meta
    .updateTable("ai_held_changes")
    .set({ status: to, decided_at: new Date() })
    .where("id", "=", changeId)
    .where("status", "=", "waiting")
    .returningAll()
    .executeTakeFirst();
  if (!won) {
    const after = await meta.selectFrom("ai_held_changes").selectAll().where("id", "=", changeId).executeTakeFirst();
    return { refusal: after ? decisionOf(after) : "That was already answered." } as const;
  }
  return { row: won, retaken: false } as const;
}

/** Delete it: replay the request as the person, once. */
export async function confirmHeldChange(changeId: string, userId: string): Promise<HeldOutcome> {
  const c = await claim(changeId, userId, "done");
  if ("refusal" in c) return { ok: false, message: c.refusal! };
  const row = c.row;
  const org = await meta.selectFrom("orgs").select(["slug"]).where("id", "=", row.org_id).executeTakeFirst();
  let outcome: string;
  let ok = false;
  try {
    // The person's own session: no AI door, so it runs as if they had pressed
    // delete themselves, under their own role and capability checks.
    const token = await signSession(userId);
    const r = await apiFetch(`${selfOrigin()}/api/v1/orgs/${org?.slug ?? ""}${row.path}`, {
      method: row.method,
      headers: { authorization: `Bearer ${token}` },
    });
    const body = (await r.json().catch(() => ({}))) as { error?: { message?: string } };
    // Run again after one that died: a record already gone is the first
    // run's delete, which landed before its outcome could be kept.
    ok = r.ok || (c.retaken && r.status === 404);
    outcome = ok ? `Deleted ${row.summary}.` : body.error?.message ?? `The delete did not go through (${r.status}).`;
  } catch (err) {
    outcome = `The delete did not go through: ${(err as Error).message}`;
  }
  await meta.updateTable("ai_held_changes").set({ status: ok ? "done" : "failed", outcome }).where("id", "=", changeId).execute();
  await settleCard(row.notification_id, userId);
  if (ok) await settleSiblings(row, outcome);
  return ok ? { ok: true, message: outcome } : { ok: false, message: outcome };
}

/** Keep it: nothing happens, and the card stops asking. */
export async function keepHeldChange(changeId: string, userId: string): Promise<HeldOutcome> {
  const c = await claim(changeId, userId, "kept");
  if ("refusal" in c) return { ok: false, message: c.refusal! };
  await meta.updateTable("ai_held_changes").set({ outcome: "kept" }).where("id", "=", changeId).execute();
  await settleCard(c.row.notification_id, userId);
  await settleSiblings(c.row, `Kept ${c.row.summary}. Nothing was deleted.`);
  return { ok: true, message: `Kept ${c.row.summary}. Nothing was deleted.` };
}
