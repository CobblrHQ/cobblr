// Handing things over across a share (docs/design-decisions/share-spaces.md
// §6, #4627 §3).
//
// The giver offers records (or, from a share space, scan inbox rows). Each
// becomes an offer row here ('out') and a change to the other side, which
// lands the thing in its scan inbox as an offer ('in') through the inbox's
// OfferIntake. The receiver takes it (it stays, or in a share space moves to
// a workspace of theirs), passes, or leaves it for later; the giver hears the
// answer. Taken, the giver's record is "Given away to <them>"
// (platform:mark-gone's lifecycle); sent back within SEND_BACK_DAYS, both
// sides return to how they were. The giver can withdraw an open offer.
//
// Every change between the sides names the giver's offer id; each side keeps
// its own row and decides for itself what a change may do to its things.

import { productName } from "./product-name.js";
import { titleVariantsOf } from "@cobblr/platform-contract/display-identity";
import { randomUUID } from "node:crypto";
import { sql } from "kysely";
import { platform, ActionRefusal } from "@cobblr/platform-contract";
import {
  RECORD_OFFER_KEY,
  SEND_BACK_DAYS,
  readRecordOffer,
  type OfferDecision,
  type OfferIntake,
  type OfferState,
  type OfferedThing,
} from "@cobblr/platform-contract/share-offer";
import { ORG_ROLES, roleHoldsEveryCapability } from "@cobblr/platform-contract/org-roles";
import { meta } from "../db/meta.js";
import { bringBack, markGone } from "./dispositions.js";
import { readRecordDisposition } from "@cobblr/platform-contract/disposition";
import { lookup, resolveKind } from "./entities.js";
import { resolveFieldDefsForKind } from "./field-defs.js";
import { PROVENANCE_FIELDS } from "@cobblr/platform-contract/provenance-fields";
import { fileIdFromRawPath } from "./file-paths.js";
import { addShareEndingPass, enqueueShareOp, flushShareLink, getShareLink, queueShareOpIn, registerShareOp, type ShareLinkRow } from "./share-sync.js";

type RecordSource = { org_id: string; kind: string; id: string };
type InboxSource = { org_id: string; inbox_id: string };
type Source = RecordSource | InboxSource;
type Landed = { org_id: string; inbox_id: string };
const isRecord = (s: Source): s is RecordSource => "kind" in s;

function intake(): OfferIntake {
  const i = platform().scan.offerIntake();
  // A change is never dropped: without an inbox to land in, it fails and is
  // tried again once one is there.
  if (!i) throw new Error("this workspace has no scan inbox to receive offers into");
  return i;
}

const MAX_PHOTOS = 4;
const MAX_PHOTO_BYTES = 8 * 1024 * 1024;

async function photosOf(orgId: string, kind: string, id: string, imagePath: unknown): Promise<OfferedThing["photos"]> {
  const fileIds: string[] = [];
  const own = fileIdFromRawPath(imagePath);
  if (own) fileIds.push(own);
  const [module, type] = kind.split(":");
  const att = await platform()
    .files.listAttachments(orgId, { source_module: module ?? kind, source_type: type ?? kind, source_id: id })
    .catch(() => null);
  for (const a of att ?? []) if (a.kind === "image" && !fileIds.includes(a.fileId)) fileIds.push(a.fileId);
  const out: OfferedThing["photos"] = [];
  for (const f of fileIds.slice(0, MAX_PHOTOS)) {
    const got = (await platform().files.read(orgId, f, "medium").catch(() => null)) ?? (await platform().files.read(orgId, f, "original").catch(() => null));
    if (got && got.bytes.byteLength <= MAX_PHOTO_BYTES) out.push({ mime: got.mimeType, data: Buffer.from(got.bytes).toString("base64") });
  }
  return out;
}

/** A record as a thing to hand over: its name, its make, its fields by their
 *  labels, its photos. */
/** The collection a record is kept in: its module and, for a collection of
 *  its own, the instance, whichever kind its page named it by (#4682). */
async function collectionOf(orgId: string, kind: string, f: Record<string, unknown>): Promise<{ module: string; instance: string | null }> {
  const r = await resolveKind(orgId, kind).catch(() => ({ base: kind, instance: null as string | null }));
  const module = r.base.split(":")[0]!;
  const own = typeof f.instance === "string" && f.instance && f.instance !== module ? f.instance : null;
  return { module, instance: r.instance ?? own };
}

/** A record's count, through its kind's quantity field; null when it has none. */
function quantityOf(f: Record<string, unknown>, fields: ReadonlyArray<{ name: string; role?: string | null }> | undefined): number | null {
  const name = fields?.find((d) => d.role === "quantity")?.name ?? (f.quantity !== undefined ? "quantity" : null);
  if (!name) return null;
  const v = f[name];
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN;
  return Number.isFinite(n) ? n : null;
}

export async function recordAsThing(orgId: string, kind: string, id: string): Promise<OfferedThing | null> {
  const ent = await lookup(orgId, kind, id);
  if (!ent) return null;
  const f = (ent.fields ?? {}) as Record<string, unknown>;
  const metaBag = (f.metadata && typeof f.metadata === "object" ? f.metadata : {}) as Record<string, unknown>;
  const defs = await platform().entities.fieldsFor(orgId, kind).catch(() => []);
  const fields: Record<string, string> = {};
  for (const d of defs) {
    const v = d.native ? f[d.name] : metaBag[d.name];
    if (v === null || v === undefined || v === "" || typeof v === "object") continue;
    fields[d.display_label || d.name] = String(v);
  }
  const kindRec = await platform().entities.getKind(kind).catch(() => null);
  const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : null);
  return {
    name: ent.title,
    manufacturer: str(f.manufacturer),
    model: str(f.model),
    kind_words: kindRec?.display_name ?? null,
    collection: await collectionOf(orgId, kind, f),
    // How many there are, read through the field the kind declares as its
    // quantity (inventory's is `qty`), as the number it says: a numeric column
    // reads as text ("2.000"). Reading `quantity` found nothing, and every
    // copy arrived proposing 1 (#5935).
    quantity: quantityOf(f, kindRec?.fields),
    notes: str(f.notes) ?? str(f.description),
    title_variants: titleVariantsOf(metaBag),
    fields,
    photos: await photosOf(orgId, kind, id, f.image_path),
  };
}

export interface OfferTarget {
  link_id: string;
  /** Who it goes to ("Sam", the person a share links to). */
  to: string;
}

/** The shares this person can hand things over through from this workspace:
 *  the ones this workspace is shared over, and, when they are in share spaces
 *  on this Cobblr, the sharers of those. */
export async function offerTargets(orgId: string, userId: string): Promise<OfferTarget[]> {
  const rows = await meta
    .selectFrom("share_links as l")
    .select(["l.id", "l.peer_name", "l.label", "l.org_id"])
    .where("l.status", "=", "active")
    .where(sql<boolean>`coalesce(l.settings->>'purpose', '') <> 'own'`)
    .where((eb) =>
      eb.or([
        eb("l.org_id", "=", orgId),
        eb.and([
          eb("l.side", "=", "share"),
          eb("l.org_id", "in", eb.selectFrom("org_memberships").select("org_id").where("user_id", "=", userId)),
        ]),
      ]),
    )
    .orderBy("l.created_at")
    .execute();
  return rows.map((r) => ({ link_id: r.id, to: r.peer_name ?? r.label ?? "them" }));
}

async function mayOfferOver(orgId: string, userId: string, linkId: string): Promise<ShareLinkRow | null> {
  const ok = (await offerTargets(orgId, userId)).some((t) => t.link_id === linkId);
  const link = ok ? await getShareLink(linkId) : null;
  return link?.status === "active" ? link : null;
}

async function sendOffers(link: ShareLinkRow, userId: string | null, items: Array<{ source: Source; thing: OfferedThing }>): Promise<string[]> {
  const batch = randomUUID();
  const fromName = await nameOf(userId);
  const ids: string[] = [];
  for (const it of items) {
    const row = await meta
      .insertInto("share_offers")
      .values({ link_id: link.id, direction: "out", batch, title: it.thing.name, source: JSON.stringify(it.source) as never, created_by: userId })
      .returning("id")
      .executeTakeFirstOrThrow();
    ids.push(row.id);
    await enqueueShareOp(link.id, "offer.create", { offer_id: row.id, batch, from_name: fromName, thing: it.thing as unknown as Record<string, unknown> }, `offer.create:${row.id}`);
  }
  return ids;
}

async function nameOf(userId: string | null): Promise<string | null> {
  if (!userId) return null;
  const u = await meta.selectFrom("users").select(["display_name", "email"]).where("id", "=", userId).executeTakeFirst();
  return u?.display_name || u?.email?.split("@")[0] || null;
}

async function sourceAlreadyOffered(source: Source): Promise<string | null> {
  // The ledger survives a failed source mark, and a record has the same id
  // through its collection and module kinds.
  const identity = isRecord(source) ? { org_id: source.org_id, id: source.id } : source;
  const active = await meta.selectFrom("share_offers").select(["id", "status"])
    .where("direction", "=", "out")
    .where("source", "@>", JSON.stringify(identity) as never)
    .where("status", "in", ["offered", "maybe", "taken"])
    .executeTakeFirst();
  if (!active) return null;
  return active.status === "taken"
    ? "has already been taken. Ask its recipient to send it back first."
    : "is already offered. Withdraw that offer before offering it again.";
}

/** Offer records of this workspace to the person a share links to. Each is
 *  marked "offered to <them>" until they answer. */
export async function offerRecords(
  orgId: string,
  userId: string,
  linkId: string,
  kind: string,
  ids: readonly string[],
): Promise<{ ok: true; offered: number; to: string } | { ok: false; error: string }> {
  return platform().exclusive.serial(`share-offers:${orgId}`, async () => {
    const link = await mayOfferOver(orgId, userId, linkId);
    if (!link) return { ok: false, error: "That share is not one you can hand things over through from here." };
    const items: Array<{ source: Source; thing: OfferedThing }> = [];
    for (const id of new Set(ids)) {
      const ent = await lookup(orgId, kind, id);
      if (!ent) return { ok: false, error: `no ${kind} record with id ${id}` };
      const fields = ent.fields as Record<string, unknown>;
      if (readRecordDisposition(fields.metadata ?? fields)) return { ok: false, error: `${ent.title} is no longer yours. Bring it back before offering it.` };
      const refusal = await sourceAlreadyOffered({ org_id: orgId, kind, id });
      if (refusal) return { ok: false, error: `${ent.title} ${refusal}` };
      const thing = await recordAsThing(orgId, kind, id);
      if (!thing) return { ok: false, error: `no ${kind} record with id ${id}` };
      items.push({ source: { org_id: orgId, kind, id }, thing });
    }
    const offerIds = await sendOffers(link, userId, items);
    const to = link.peer_name ?? "them";
    for (const [i, it] of items.entries()) {
      const s = it.source as RecordSource;
      await platform().entities.mergeMetadata(orgId, s.kind, s.id, { [RECORD_OFFER_KEY]: { offer_id: offerIds[i], to } });
    }
    return { ok: true, offered: items.length, to };
  });
}

/** Offer rows of a share space's scan inbox to its sharer. */
export async function offerInboxItems(
  orgId: string,
  inboxIds: string[],
  opts: { userId: string },
): Promise<{ ok: true; offered: number } | { ok: false; error: string }> {
  return platform().exclusive.serial(`share-offers:${orgId}`, async () => {
    const link = await meta.selectFrom("share_links").select("id").where("org_id", "=", orgId).where("side", "=", "share").where("status", "=", "active").where(sql<boolean>`coalesce(settings->>'purpose', '') <> 'own'`).executeTakeFirst();
    if (!link) return { ok: false, error: "Only a shared workspace offers its scans to the person who shared it." };
    const row = await getShareLink(link.id);
    if (!row) return { ok: false, error: "That share has ended." };
    const items: Array<{ source: Source; thing: OfferedThing }> = [];
    for (const inboxId of new Set(inboxIds)) {
      const refusal = await sourceAlreadyOffered({ org_id: orgId, inbox_id: inboxId });
      if (refusal) return { ok: false, error: `That scan ${refusal}` };
      const thing = await intake().asThing(orgId, inboxId);
      if (!thing) return { ok: false, error: "One of those scans is no longer in the inbox." };
      items.push({ source: { org_id: orgId, inbox_id: inboxId }, thing });
    }
    await sendOffers(row, opts.userId, items);
    for (const it of items) await intake().mark(orgId, (it.source as InboxSource).inbox_id, "offered");
    return { ok: true, offered: items.length };
  });
}

/** The offer an inbox row came as. The row is in the inbox before its offer
 *  records where it landed (routing it comes between), and a person can
 *  answer it in that gap (#7711). The row carries its offer's id from the
 *  moment it exists, so one look finds the offer either way: landed here, or
 *  not landed yet, when the landing is recorded here. Two looks, by the
 *  landing and then among offers not landed, missed one whose landing was
 *  recorded between them (#7743). */
async function inRowFor(orgId: string, inboxId: string) {
  const offerId = (await intake().state(orgId, inboxId)).offer_id;
  await heldAt(orgId, "decide");
  const row = await meta
    .selectFrom("share_offers as o")
    .innerJoin("share_links as l", "l.id", "o.link_id")
    .select(["o.id", "o.link_id", "o.peer_offer_id", "o.status", "o.landed", "l.side", "l.peer_name"])
    .where("o.direction", "=", "in")
    .where("l.org_id", "=", orgId)
    .where((eb) => {
      const here = eb(sql<string>`o.landed->>'inbox_id'`, "=", inboxId);
      return offerId ? eb.or([here, eb.and([eb("o.id", "=", offerId), eb("o.landed", "is", null)])]) : here;
    })
    .executeTakeFirst();
  if (!row || row.landed) return row;
  const at: Landed = { org_id: orgId, inbox_id: inboxId };
  await meta.updateTable("share_offers").set({ landed: JSON.stringify(at) as never }).where("id", "=", row.id).where("landed", "is", null).execute();
  return { ...row, landed: at };
}

const open = (s: string) => s === "offered" || s === "maybe";

/** Who an arrival is routed as: the person given, or the workspace's first
 *  owner or admin (whoever set the share up is one of them). */
async function routeAs(orgId: string, userId?: string): Promise<{ userId: string; orgSlug: string } | null> {
  const org = await meta.selectFrom("orgs").select("slug").where("id", "=", orgId).executeTakeFirst();
  if (!org) return null;
  const who =
    userId ??
    (
      await meta
        .selectFrom("org_memberships")
        .select("user_id")
        .where("org_id", "=", orgId)
        .where("role", "in", ORG_ROLES.filter((r) => roleHoldsEveryCapability(r)))
        .orderBy("joined_at")
        .executeTakeFirst()
    )?.user_id;
  return who ? { userId: who, orgSlug: org.slug } : null;
}

type OfferAnswer = { ok: true; landed?: { orgId: string; inboxId: string } } | { ok: false; error: string };

/** A person answered an offer in their inbox (PlatformShares.decideOffer). */
export async function decideOffer(
  orgId: string,
  inboxId: string,
  decision: OfferDecision,
  opts: { userId: string; into?: string | null },
): Promise<OfferAnswer> {
  const found = await inRowFor(orgId, inboxId);
  if (!found) {
    // Taken into a workspace of the person's own, and the api stopped after
    // the commit before the share copy went: the copy still shows, and
    // touching it finishes the move rather than refusing (#9071).
    const offerId = (await intake().state(orgId, inboxId)).offer_id;
    if (!offerId) return { ok: false, error: "That is not an offer here." };
    return platform().exclusive.serial<OfferAnswer>(`share-answer:${offerId}`, async () => {
      const left = await takenFromHere(orgId, inboxId);
      if (!left) return { ok: false, error: "That is not an offer here." };
      await finishTakeInto(orgId, inboxId, left);
      return { ok: true, landed: { orgId: left.org_id, inboxId: left.inbox_id } };
    });
  }
  return platform().exclusive.serial<OfferAnswer>(`share-answer:${found.id}`, async () => {
  // Delivery and Send back share the dedicated lock. Row locks cover only
  // intent and acknowledgement, leaving the server pool free for intake.
  if (decision === "taken" && found.side === "share" && opts.into && opts.into !== orgId) {
    const member = await meta.selectFrom("org_memberships").select("org_id").where("org_id", "=", opts.into).where("user_id", "=", opts.userId).executeTakeFirst();
    if (!member) return { ok: false, error: "You can only take it into a workspace of yours." };
    if (!await intake().asThing(orgId, inboxId)) return { ok: false, error: "That offer is no longer in the inbox." };
  }
  const intent = { decision, userId: opts.userId, into: opts.into ?? null, inboxId };
  const prepared = await meta.transaction().execute(async trx => {
    const held = await trx.selectFrom("share_offers").select(["status", "decision_intent"]).where("id", "=", found.id).forNoKeyUpdate().executeTakeFirst();
    if (!held || !open(held.status)) return false;
    if (held.decision_intent && (held.decision_intent.decision !== decision || held.decision_intent.userId !== opts.userId || held.decision_intent.into !== intent.into)) throw new ActionRefusal("This offer is finishing an earlier answer. Retry that answer first.");
    if (!held.decision_intent) await trx.updateTable("share_offers").set({ decision_intent: intent }).where("id", "=", found.id).execute();
    return true;
  });
  if (!prepared) return { ok: false, error: "That offer was already answered." };
  return deliverOfferAnswer(found.id);
  });
}

async function deliverOfferAnswer(offerId: string): Promise<OfferAnswer> {
 const found = await meta.selectFrom("share_offers as o").innerJoin("share_links as l", "l.id", "o.link_id")
  .select(["o.id", "o.link_id", "o.peer_offer_id", "o.status", "o.landed", "o.decision_intent", "l.side", "l.peer_name", "l.org_id"])
  .where("o.id", "=", offerId).executeTakeFirst();
 if (!found?.decision_intent) return { ok: false, error: "That offer has no pending answer." };
 const intent = found.decision_intent, decision = intent.decision, opts = { userId: intent.userId, into: intent.into };
 const orgId = found.org_id, inboxId = intent.inboxId ?? (found.landed as Landed | null)?.inbox_id;
 if (!inboxId) throw new Error("This pending offer has no source inbox. Review its saved answer.");
 if (!open(found.status)) {
  if (found.status !== decision) throw new Error("This offer changed before delivery. Review its saved answer.");
  const landed = found.landed as Landed | null;
  if (landed && landed.org_id !== orgId) await finishTakeInto(orgId, inboxId, landed);
  await meta.updateTable("share_offers").set({ decision_intent: null }).where("id", "=", found.id).execute();
  return { ok: true, ...(landed && landed.org_id !== orgId ? { landed: { orgId: landed.org_id, inboxId: landed.inbox_id } } : {}) };
 }
 const byName = await nameOf(opts.userId);
  const delivered = await answerOffer(orgId, inboxId, found, decision, opts);
  if (!delivered.ok) {
    await meta.updateTable("share_offers").set({ decision_intent: null }).where("id", "=", found.id).execute();
    return delivered;
  }
  const answered = await meta.transaction().execute(async trx => {
    const held = await trx.selectFrom("share_offers").select("status").where("id", "=", found.id).forNoKeyUpdate().executeTakeFirstOrThrow();
    if (!open(held.status)) return { done: false as const, status: held.status };
    const landed = delivered.landed ? { org_id: delivered.landed.orgId, inbox_id: delivered.landed.inboxId } : found.landed;
    // LANDED-OVER: the committed answer acknowledges only this offer's keyed delivery.
    await trx.updateTable("share_offers").set({ status: decision, decided_at: new Date(), ...(decision === "taken" ? { taken_at: new Date() } : {}), landed: JSON.stringify(landed) as never }).where("id", "=", found.id).execute();
    await queueShareOpIn(trx, found.link_id!, "offer.decided", { offer_id: found.peer_offer_id, decision, by_name: byName }, `offer.decided:${found.id}:${decision}`);
    return { done: true as const, ...delivered };
  });
  if (!answered.done) return { ok: false, error: `That offer was already ${answered.status}.` };
  if (!answered.ok) return answered;
  if (answered.landed && answered.landed.orgId !== orgId) await finishTakeInto(orgId, inboxId, { org_id: answered.landed.orgId, inbox_id: answered.landed.inboxId });
  await meta.updateTable("share_offers").set({ decision_intent: null }).where("id", "=", found.id).execute();
  void flushShareLink(found.link_id!).catch((err) => console.error(`[share] flush of ${found.link_id} failed:`, err));
  return { ok: true, ...(answered.landed ? { landed: answered.landed } : {}) };
}

async function answerOffer(
  orgId: string,
  inboxId: string,
  row: NonNullable<Awaited<ReturnType<typeof inRowFor>>>,
  decision: OfferDecision,
  opts: { userId: string; into?: string | null },
): Promise<OfferAnswer> {
  const it = intake();
  let landed: Landed = row.landed as Landed;
  if (decision === "taken") {
    // In a share space, taking a thing means having it in a workspace of
    // your own; it stays in the share space only when asked to.
    if (row.side === "share" && opts.into && opts.into !== orgId) {
      const member = await meta.selectFrom("org_memberships").select("org_id").where("org_id", "=", opts.into).where("user_id", "=", opts.userId).executeTakeFirst();
      if (!member) return { ok: false, error: "You can only take it into a workspace of yours." };
      const thing = await it.asThing(orgId, inboxId);
      if (!thing) return { ok: false, error: "That offer is no longer in the inbox." };
      // Received before the commit, and safe to receive again: a second
      // receive of the same offer returns the row the first made. The share
      // copy goes, and the new copy is marked taken, only once the answer is
      // committed (finishTakeInto), so an answer that fails to commit leaves
      // the offer open with the thing still in the share space, and a retry
      // makes no second copy (#9071).
      const [moved] = await it.receive(opts.into, {
        session: { key: `share-take:${row.id}`, label: `From ${row.peer_name ?? "a share"}`, from: row.peer_name ?? "" },
        things: [{ offer_id: row.id, thing }],
        acquiredFrom: row.peer_name ?? "",
        acquiredOn: await platform().accounts.dayFor(opts.userId),
        as: await routeAs(opts.into, opts.userId),
      });
      if (!moved) return { ok: false, error: "That could not be taken into your workspace." };
      landed = { org_id: opts.into, inbox_id: moved.inbox_id };
    } else {
      await it.mark(orgId, inboxId, "taken");
    }
  } else if (decision === "passed") {
    await it.remove(orgId, inboxId);
  } else {
    await it.mark(orgId, inboxId, "maybe");
  }
  return { ok: true, ...(landed.org_id !== orgId ? { landed: { orgId: landed.org_id, inboxId: landed.inbox_id } } : {}) };
}

/** Where a share copy's offer went, when it was taken into another workspace. */
async function takenFromHere(orgId: string, inboxId: string): Promise<Landed | null> {
  const offerId = (await intake().state(orgId, inboxId)).offer_id;
  if (!offerId) return null;
  const row = await meta
    .selectFrom("share_offers as o")
    .innerJoin("share_links as l", "l.id", "o.link_id")
    .select(["o.landed"])
    .where("o.id", "=", offerId)
    .where("o.direction", "=", "in")
    .where("o.status", "=", "taken")
    .where("l.org_id", "=", orgId)
    .executeTakeFirst();
  const landed = (row?.landed ?? null) as Landed | null;
  return landed && landed.org_id !== orgId && landed.inbox_id ? landed : null;
}

/** The two writes a take into a person's own workspace makes once its answer
 *  is committed: the new copy marked taken, the share copy gone. Each is safe
 *  to repeat, so the next touch of a share copy left behind runs them again. */
async function finishTakeInto(shareOrgId: string, shareInboxId: string, into: { org_id: string; inbox_id: string }): Promise<void> {
  const it = intake();
  await it.mark(into.org_id, into.inbox_id, "taken");
  await it.remove(shareOrgId, shareInboxId);
}

async function offerRow(orgId: string, offerId: string) {
  return meta
    .selectFrom("share_offers as o")
    .innerJoin("share_links as l", "l.id", "o.link_id")
    .select(["o.id", "o.link_id", "o.direction", "o.peer_offer_id", "o.status", "o.source", "o.landed", "o.taken_at", "l.peer_name", "l.org_id"])
    .where("o.id", "=", offerId)
    .executeTakeFirst()
    // The share's workspace, or the one a taken thing was taken into.
    .then((r) => (r && (r.org_id === orgId || (r.landed as Landed | null)?.org_id === orgId) ? r : null));
}

/** Only the people who can offer over a share may change its offers; the
 *  workspace the offer row hangs off is checked by the caller's tenant. */
export async function mayManageOffer(orgId: string, userId: string, offerId: string): Promise<boolean> {
  const r = await meta
    .selectFrom("share_offers as o")
    .innerJoin("share_links as l", "l.id", "o.link_id")
    .select(["l.org_id", "l.side", "o.source"])
    .where("o.id", "=", offerId)
    .executeTakeFirst();
  if (!r) return false;
  if (r.org_id === orgId) return true;
  // A friend withdrawing what they offered from their own workspace.
  const src = r.source as Source | null;
  return !!src && src.org_id === orgId && (await offerTargets(orgId, userId)).length > 0;
}

/** The giver takes an open offer back. Pressed on the record (`record`), an
 *  offer whose share has gone, ledger and all, leaves nothing to take back,
 *  so the record's mark of it is cleared and that is the withdrawal (#8264). */
export async function withdrawOffer(orgId: string, offerId: string, userId: string, record?: { kind: string; id: string }): Promise<{ ok: true } | { ok: false; error: string }> {
  const row = await meta
    .selectFrom("share_offers")
    .select(["id", "link_id", "direction", "status", "source"])
    .where("id", "=", offerId)
    .executeTakeFirst();
  if (!row && record && (await markedWith(orgId, record, offerId))) {
    await clearSourceMark({ org_id: orgId, kind: record.kind, id: record.id });
    return { ok: true };
  }
  if (!row || row.direction !== "out" || !(await mayManageOffer(orgId, userId, offerId))) return { ok: false, error: "That is not an offer you made." };
  if (!open(row.status)) return { ok: false, error: `It was already ${row.status}.` };
  await meta.transaction().execute(async (trx) => {
    await trx.updateTable("share_offers").set({ status: "withdrawn", decided_at: new Date() }).where("id", "=", row.id).execute();
    await queueShareOpIn(trx, row.link_id!, "offer.withdrawn", { offer_id: row.id }, `offer.withdrawn:${row.id}`);
  });
  await clearSourceMark(row.source as Source);
  void flushShareLink(row.link_id!).catch((err) => console.error(`[share] flush of ${row.link_id} failed:`, err));
  return { ok: true };
}

/** The receiver gives a taken thing back, within SEND_BACK_DAYS. */
export async function sendBack(orgId: string, offerId: string, userId: string): Promise<{ ok: true } | { ok: false; error: string }> {
  return platform().exclusive.serial<{ ok: true } | { ok: false; error: string }>(`share-answer:${offerId}`, async () => {
  const owned = await offerRow(orgId, offerId);
  if (!owned || owned.direction !== "in") return { ok: false, error: "That is not something you were given here." };
  const pending = await meta.selectFrom("share_offers").select("decision_intent").where("id", "=", offerId).executeTakeFirst();
  if (pending?.decision_intent) {
    const delivered = await deliverOfferAnswer(offerId);
    if (!delivered.ok) return delivered;
  }
  const row = await offerRow(orgId, offerId);
  if (!row || row.direction !== "in") return { ok: false, error: "That is not something you were given here." };
  if (row.status !== "taken" || !row.taken_at) return { ok: false, error: "Only a thing you took can be sent back." };
  if (Date.now() - row.taken_at.getTime() > SEND_BACK_DAYS * 86_400_000) return { ok: false, error: `It can be sent back within ${SEND_BACK_DAYS} days of taking it.` };
  const landed = row.landed as Landed | null;
  if (landed) {
    const it = intake();
    const st = await it.state(landed.org_id, landed.inbox_id);
    if (st.status === "waiting") await it.remove(landed.org_id, landed.inbox_id);
    else if (st.status === "filed" && st.record) {
      const r = await markGone(landed.org_id, userId, st.record.kind, [st.record.id], { how: "given-away", to: row.peer_name, note: "Sent back" });
      if (!r.ok) return { ok: false, error: r.error };
    }
  }
  await meta.transaction().execute(async (trx) => {
    await trx.updateTable("share_offers").set({ status: "returned", decided_at: new Date() }).where("id", "=", row.id).execute();
    await queueShareOpIn(trx, row.link_id!, "offer.returned", { offer_id: row.peer_offer_id }, `offer.returned:${row.id}`);
  });
  void flushShareLink(row.link_id!).catch((err) => console.error(`[share] flush of ${row.link_id} failed:`, err));
  return { ok: true };
  });
}

/** The hand-over a record here came from, while it can still be sent back:
 *  so the record itself offers Send back, not only Settings, Sharing (#4684). */
export async function receivedOffer(orgId: string, id: string): Promise<{ offer_id: string; from: string | null; until: string } | null> {
  const since = new Date(Date.now() - SEND_BACK_DAYS * 86_400_000);
  const rows = await meta
    .selectFrom("share_offers as o")
    .innerJoin("share_links as l", "l.id", "o.link_id")
    .select(["o.id", "o.landed", "o.taken_at", "l.peer_name"])
    .where("o.direction", "=", "in")
    .where("o.status", "=", "taken")
    .where("o.taken_at", ">", since)
    .where(sql<string>`(o.landed->>'org_id')`, "=", orgId)
    .execute();
  if (!rows.length) return null;
  const it = platform().scan.offerIntake();
  if (!it) return null;
  for (const r of rows) {
    const landed = r.landed as Landed;
    const st = await it.state(landed.org_id, landed.inbox_id).catch(() => null);
    if (st?.status === "filed" && st.record?.id === id) {
      return { offer_id: r.id, from: r.peer_name, until: new Date(r.taken_at!.getTime() + SEND_BACK_DAYS * 86_400_000).toISOString() };
    }
  }
  return null;
}

async function markedWith(orgId: string, record: { kind: string; id: string }, offerId: string): Promise<boolean> {
  const rec = await lookup(orgId, record.kind, record.id).catch(() => null);
  return readRecordOffer(((rec?.fields ?? {}) as Record<string, unknown>).metadata)?.offer_id === offerId;
}

/** A share that ends calls its open offers off, both ways: the giver's record
 *  is no longer marked offered, and what waited in an inbox, unanswered,
 *  leaves it. What was taken stays taken (#8264). */
async function callOffOpenOffers(link: ShareLinkRow): Promise<void> {
  const rows = await meta
    .selectFrom("share_offers")
    .select(["id", "direction", "source", "landed"])
    .where("link_id", "=", link.id)
    .where("status", "in", ["offered", "maybe"])
    .execute();
  for (const r of rows) {
    // Where it landed as this call-off leaves it, not as first read: an
    // arrival is in the inbox before its landing is recorded (#7711). One
    // recorded after this, the landing sees called off and removes (#9133).
    const called = await meta.updateTable("share_offers").set({ status: "withdrawn", decided_at: new Date() }).where("id", "=", r.id).where("status", "in", ["offered", "maybe"]).returning(["landed"]).executeTakeFirst();
    if (!called) continue;
    if (r.direction === "out") await clearSourceMark(r.source as Source | null);
    else await removeWaitingArrival(called.landed as Landed | null);
  }
}

/** An unanswered arrival leaves the inbox; one already answered stays.
 *  Answers whether it went. */
async function removeWaitingArrival(landed: Landed | null): Promise<boolean> {
  if (!landed || (await intake().state(landed.org_id, landed.inbox_id)).status !== "waiting") return false;
  await intake().remove(landed.org_id, landed.inbox_id);
  return true;
}

/** Arrivals in this workspace's inbox whose offer an ended share called off
 *  before #9133, removed: each still waits, an offer nobody can answer.
 *  Only offers decided before `since` (heal-called-off-arrivals.ts). */
export async function healCalledOffArrivalsIn(orgId: string, since: Date): Promise<number> {
  const rows = await meta
    .selectFrom("share_offers as o")
    .innerJoin("share_links as l", "l.id", "o.link_id")
    .select(["o.landed"])
    .where("l.org_id", "=", orgId)
    .where("o.direction", "=", "in")
    .where("o.status", "=", "withdrawn")
    .where("o.landed", "is not", null)
    .where("o.decided_at", "<", since)
    .execute();
  let removed = 0;
  for (const r of rows) {
    const landed = r.landed as Landed | null;
    if (landed?.org_id === orgId && (await removeWaitingArrival(landed))) removed++;
  }
  return removed;
}

async function clearSourceMark(src: Source | null): Promise<void> {
  if (!src) return;
  if (isRecord(src)) await platform().entities.mergeMetadata(src.org_id, src.kind, src.id, { [RECORD_OFFER_KEY]: null }).catch(() => undefined);
  else await intake().mark(src.org_id, src.inbox_id, "withdrawn").catch(() => undefined);
}

export interface OfferView {
  id: string;
  direction: "out" | "in";
  title: string;
  status: OfferState;
  peer_name: string | null;
  created_at: Date;
  taken_at: Date | null;
  can_withdraw: boolean;
  can_send_back: boolean;
  can_undo?: boolean;
  send_mode?: "copy" | "move";
  send_file?: {id: string; transport: "file-export" | "file-import"; state: string; can_download: boolean; can_undo: boolean; connected?: boolean; can_remote_undo?: boolean; can_restore?: boolean};
}

/** What has been handed over through this workspace's shares, newest first. */
export async function listOffers(orgId: string, userId?: string): Promise<OfferView[]> {
  const rows = await meta
    .selectFrom("share_offers as o")
    .leftJoin("share_links as l", "l.id", "o.link_id")
    .select(["o.id", "o.direction", "o.title", "o.status", "o.created_at", "o.taken_at", "l.peer_name", "o.transfer", "o.target_org_id", "o.created_by", "o.batch"])
    .where((eb) => eb.or([
      eb("l.org_id", "=", orgId),
      eb(sql<string>`o.source->>'org_id'`, "=", orgId),
      eb("o.target_org_id", "=", orgId),
      eb.and([eb("o.direction", "=", "in"), eb(sql<string>`o.landed->>'org_id'`, "=", orgId)]),
    ]))
    .orderBy("o.created_at", "desc")
    .limit(200)
    .execute();
  const now = Date.now();
  return rows.map((r) => ({
    ...(r.transfer && ["file-export", "file-import"].includes((r.transfer as {transport?: string}).transport ?? "") ? {send_file: {id: r.batch!, transport: (r.transfer as {transport: "file-export" | "file-import"}).transport, state: (r.transfer as {state: string}).state, can_download: r.created_by === userId, can_undo: r.created_by === userId && r.target_org_id === orgId && (r.transfer as {state: string}).state === "complete", ...((r.transfer as {connected?: unknown}).connected ? {connected: true, can_remote_undo: r.created_by === userId && (r.transfer as {state: string}).state === "complete" && !(r.transfer as {connected: {return_receipt?: unknown}}).connected.return_receipt, can_restore: r.created_by === userId && (r.transfer as {mode: string}).mode === "move" && (r.transfer as {state: string}).state === "complete" && !!(r.transfer as {connected: {return_receipt?: unknown}}).connected.return_receipt} : {})}} : {}),
    id: r.id,
    direction: r.target_org_id === orgId ? "in" : r.direction,
    title: r.title,
    status: r.status as OfferState,
    peer_name: r.target_org_id ? String((r.transfer as { target_name?: string; source_name?: string })[r.target_org_id === orgId ? "source_name" : "target_name"] ?? "your workspace") : (r.transfer as {transport?: string;target_name?: string} | null)?.transport === "file-export" ? (r.transfer as {target_name?: string}).target_name ?? `another ${productName()}` : r.peer_name,
    ...(r.target_org_id ? { can_undo: r.target_org_id !== orgId && r.created_by === userId && ["complete", "undoing"].includes((r.transfer as { state?: string }).state ?? ""), send_mode: (r.transfer as { mode: "copy" | "move" }).mode } : {}),
    created_at: r.created_at,
    taken_at: r.taken_at,
    can_withdraw: !r.transfer && !r.target_org_id && r.direction === "out" && open(r.status),
    can_send_back: !r.transfer && !r.target_org_id && r.direction === "in" && r.status === "taken" && !!r.taken_at && now - r.taken_at.getTime() <= SEND_BACK_DAYS * 86_400_000,
  }));
}

/** What the other side of a share says about offers. */
/** A taken hand-over, filed: the record says who it came from (#4683). Its
 *  History reads "<them> gave you <it> · through your share" whatever its
 *  fields, and where its collection keeps provenance (Acquired from, Acquired
 *  on), those are filled, unless someone already did. */
async function noteHandedOverFiled(p: { orgId?: unknown; itemId?: unknown; targetModule?: unknown; targetKind?: unknown; entityId?: unknown }): Promise<void> {
  const orgId = typeof p.orgId === "string" ? p.orgId : "";
  const itemId = typeof p.itemId === "string" ? p.itemId : "";
  const entityId = typeof p.entityId === "string" ? p.entityId : "";
  if (!orgId || !itemId || !entityId || typeof p.targetModule !== "string" || typeof p.targetKind !== "string") return;
  const row = await meta
    .selectFrom("share_offers as o")
    .innerJoin("share_links as l", "l.id", "o.link_id")
    .select(["o.taken_at", "l.peer_name"])
    .where("o.direction", "=", "in")
    .where("o.status", "=", "taken")
    .where(sql<string>`(o.landed->>'org_id')`, "=", orgId)
    .where(sql<string>`(o.landed->>'inbox_id')`, "=", itemId)
    .executeTakeFirst();
  if (!row) return;
  const from = row.peer_name ?? "someone you share with";
  const kind = p.targetKind.includes(":") ? p.targetKind : `${p.targetModule}:${p.targetKind}`;
  const [module, entityType] = kind.split(":", 2);
  const roles = new Map((await resolveFieldDefsForKind(orgId, kind).catch(() => [])).map((d) => [d.field_role, d.name] as const));
  const rec = await lookup(orgId, kind, entityId).catch(() => null);
  const have = ((rec?.fields as Record<string, unknown> | undefined)?.metadata ?? {}) as Record<string, unknown>;
  const fill: Record<string, unknown> = {};
  const fromField = roles.get(PROVENANCE_FIELDS.from.field_role);
  const onField = roles.get(PROVENANCE_FIELDS.on.field_role);
  if (fromField && !have[fromField]) fill[fromField] = from;
  if (onField && !have[onField] && row.taken_at) fill[onField] = await platform().accounts.dayFor(null, { now: row.taken_at });
  if (Object.keys(fill).length) await platform().entities.mergeMetadata(orgId, kind, entityId, fill).catch(() => undefined);
  // The History line last: once it says who gave it, the record's fields say
  // so too. Logged first, a read between the two found the line and an empty
  // Acquired from (#9401).
  await platform().activity.log({ orgId, userId: null, action: "record_handed_over", ref: { module: module ?? null, entityType: entityType ?? kind, entityId }, via: { kind: "share", label: from } });
}

/** Test-only: the next `times` runs of one hand-over step in a workspace
 *  throw, as a failed write would, so a test can see the retry finish it. */
export type HandOverStep = "receive" | "give-away" | "bring-back";
const handOverFailures = new Map<string, number>();
export function failHandOverStepForTests(orgId: string, step: HandOverStep, times: number): void {
  if (times > 0) handOverFailures.set(`${orgId}/${step}`, times);
  else handOverFailures.delete(`${orgId}/${step}`);
}
function injectedFailure(orgId: string, step: HandOverStep): void {
  const left = handOverFailures.get(`${orgId}/${step}`) ?? 0;
  if (left <= 0) return;
  failHandOverStepForTests(orgId, step, left - 1);
  throw new Error(`the hand-over's ${step} failed (a test's injected failure)`);
}

/** Test-only: a hand-over waits up to `ms` at one point, as a slow box
 *  does: "landing", an offer in a workspace's inbox before it records where
 *  it landed (#7711); "decide", an answer to it after it read the inbox row
 *  and before it finds the offer (#7743). 0 lets every waiting one go at
 *  once. Says how many wait there now. With a `title`, only the offer of
 *  that thing waits: an earlier offer sent again meanwhile (a send that
 *  timed out on a loaded box) lands as it would, and never holds up the
 *  batch the case's own offer is behind (#8781). */
export type HandOverHold = "landing" | "decide";
const handOverHolds = new Map<string, { until: number; title?: string; waiting: Set<() => void> }>();
export function holdHandOverForTests(orgId: string, at: HandOverHold, ms: number, title?: string): number {
  const key = `${orgId}/${at}`;
  const held = handOverHolds.get(key);
  if (ms > 0) {
    handOverHolds.set(key, { until: Date.now() + ms, ...(title ? { title } : {}), waiting: held?.waiting ?? new Set() });
    return held?.waiting.size ?? 0;
  }
  handOverHolds.delete(key);
  for (const go of held?.waiting ?? []) go();
  return 0;
}
async function heldAt(orgId: string, at: HandOverHold, title?: string): Promise<void> {
  const held = handOverHolds.get(`${orgId}/${at}`);
  const left = held ? held.until - Date.now() : 0;
  if (!held || left <= 0 || (held.title && held.title !== title)) return;
  await new Promise<void>((resolve) => {
    const go = () => {
      clearTimeout(timer);
      held.waiting.delete(go);
      resolve();
    };
    const timer = setTimeout(go, left);
    held.waiting.add(go);
  });
}

/** Whether the giver still holds this record: it is not marked given away,
 *  sold or gone. What a hand-over step reads so that a retry does only the
 *  part that is not done yet. */
async function stillHeld(src: { org_id: string; kind: string; id: string }): Promise<boolean> {
  const rec = await lookup(src.org_id, src.kind, src.id).catch(() => null);
  return !readRecordDisposition(((rec?.fields ?? {}) as Record<string, unknown>).metadata);
}

export function registerShareOfferOps(): void {
  // SAYS-WHY: finishes the answer a person gave to an offer (decision_intent) when a restart cut it off; it never answers one itself.
  platform().sweeps.register({ name: "platform.offer-answers", everyMs: 30_000,
    candidates: async orgIds => {
      if (!orgIds.length) return [];
      const rows = await meta.selectFrom("share_offers as o").innerJoin("share_links as l", "l.id", "o.link_id")
        .select("l.org_id").distinct().where("o.decision_intent", "is not", null).where("l.org_id", "in", orgIds).execute();
      return rows.map(row => row.org_id);
    },
    visit: async ({ orgId }) => { await recoverOfferAnswers(orgId); },
  });
  addShareEndingPass(callOffOpenOffers);
  platform().events.on("core-scan.scan.confirmed", "platform", (payload) => noteHandedOverFiled((payload ?? {}) as Record<string, unknown>).catch((err) => console.error("[share] noting a hand-over filed failed:", (err as Error).message)));
  // A thing offered: it lands in this side's scan inbox, as an offer.
  registerShareOp("offer.create", async (link, p) => {
    const offerId = String(p.offer_id ?? "");
    const thing = p.thing as OfferedThing | undefined;
    if (!offerId || !thing?.name) throw new Error("an offer without its thing");
    const from = (typeof p.from_name === "string" && p.from_name) || link.peer_name || "them";
    // The row says the offer arrived; `landed` says it reached the inbox. A
    // try that failed between the two is retried and resumes at the inbox:
    // the row alone once ended the retry, and the offer never landed (#7133).
    // Receiving is keyed by the offer, so a try that did land finds it.
    const existing = await meta.selectFrom("share_offers").select(["id", "landed"]).where("link_id", "=", link.id).where("peer_offer_id", "=", offerId).executeTakeFirst();
    if (existing?.landed) return;
    const row =
      existing ??
      (await meta
        .insertInto("share_offers")
        .values({ link_id: link.id, direction: "in", peer_offer_id: offerId, batch: String(p.batch ?? offerId), title: thing.name.slice(0, 300) })
        // The same offer delivered twice at once (an outbox retry racing its
        // first try): it landed once, and the second has nothing to do.
        .onConflict((oc) => oc.columns(["link_id", "peer_offer_id"]).where("peer_offer_id", "is not", null).doNothing())
        .returning("id")
        .executeTakeFirst());
    if (!row) return;
    injectedFailure(link.org_id, "receive");
    const [landed] = await intake().receive(link.org_id, {
      session: { key: `share:${link.id}:${String(p.batch ?? offerId)}`, label: `Offered by ${from}`, from },
      things: [{ offer_id: row.id, thing }],
      acquiredFrom: from,
      acquiredOn: await platform().accounts.dayFor(null),
      as: await routeAs(link.org_id),
    });
    await heldAt(link.org_id, "landing", thing.name);
    if (!landed) return;
    const at: Landed = { org_id: link.org_id, inbox_id: landed.inbox_id };
    // Recorded with the status as it stands: a share that ended while this
    // landed called the offer off before it knew where (#9133). One taken in
    // the gap stays, waiting to be filed (#7711). Only where nobody recorded
    // it first: an answer in the gap already did (inRowFor, answerOffer), and
    // one taken into a workspace of the person's own said that workspace.
    // Written over, it went back to the share space, and the arrival left its
    // destination's Handed over history and its Send back (#9626).
    const recorded = await meta.updateTable("share_offers").set({ landed: JSON.stringify(at) as never }).where("id", "=", row.id).where("landed", "is", null).returning(["status"]).executeTakeFirst();
    if (recorded?.status === "withdrawn") await removeWaitingArrival(at);
  });

  // The other side answered one of ours.
  registerShareOp("offer.decided", async (link, p) => {
    const decision = p.decision as OfferDecision;
    const row = await meta.selectFrom("share_offers").select(["id", "source", "status"]).where("id", "=", String(p.offer_id ?? "")).where("link_id", "=", link.id).where("direction", "=", "out").executeTakeFirst();
    if (!row) return;
    // The status is the decision; what it does to the giver's record follows.
    // A retry after that failed finds the status already set to this
    // decision and finishes the rest, instead of returning at "not open" and
    // leaving the giver's record active beside the receiver's (#7133).
    if (open(row.status)) {
      await meta
        .updateTable("share_offers")
        .set({ status: decision, decided_at: new Date(), ...(decision === "taken" ? { taken_at: new Date() } : {}) })
        .where("id", "=", row.id)
        .execute();
    } else if (row.status !== decision) return;
    const src = row.source as Source | null;
    if (!src || decision === "maybe") return;
    if (decision === "passed") return clearSourceMark(src);
    // Taken: theirs now. A record is given away to them (history kept); a
    // scan that had not been filed leaves the inbox.
    if (isRecord(src)) {
      await platform().entities.mergeMetadata(src.org_id, src.kind, src.id, { [RECORD_OFFER_KEY]: null }).catch(() => undefined);
      if (await stillHeld(src)) {
        injectedFailure(src.org_id, "give-away");
        const r = await markGone(src.org_id, null, src.kind, [src.id], { how: "given-away", to: link.peer_name });
        if (!r.ok) throw new Error(r.error);
      }
    } else {
      await intake().remove(src.org_id, src.inbox_id);
    }
  });

  // The giver took an open offer back.
  registerShareOp("offer.withdrawn", async (link, p) => {
    const row = await meta.selectFrom("share_offers").select(["id", "status", "landed", "decision_intent"]).where("link_id", "=", link.id).where("peer_offer_id", "=", String(p.offer_id ?? "")).where("direction", "=", "in").executeTakeFirst();
    if (!row) return;
    await platform().exclusive.serial(`share-answer:${row.id}`, async () => {
      const current = await meta.selectFrom("share_offers").select(["status", "landed", "decision_intent"]).where("id", "=", row.id).executeTakeFirstOrThrow();
      if (current.decision_intent) throw new Error("An offer answer is still being delivered. Retry withdrawal after it finishes.");
      if (!open(current.status)) return;
      const landed = current.landed as Landed | null;
      if (landed) {
        const st = await intake().state(landed.org_id, landed.inbox_id);
        if (st.status === "waiting") await intake().remove(landed.org_id, landed.inbox_id);
      }
      await meta.updateTable("share_offers").set({ status: "withdrawn", decided_at: new Date() }).where("id", "=", row.id).execute();
    });
  });

  // The receiver sent a taken thing back: it is the giver's again.
  registerShareOp("offer.returned", async (link, p) => {
    const row = await meta.selectFrom("share_offers").select(["id", "source", "status"]).where("id", "=", String(p.offer_id ?? "")).where("link_id", "=", link.id).where("direction", "=", "out").executeTakeFirst();
    if (!row || (row.status !== "taken" && row.status !== "returned")) return;
    // Returned first, because bringBack refuses a record a hand-over still
    // says is theirs; a retry after bringBack failed finds "returned" and
    // brings it back then (#7133).
    if (row.status === "taken") await meta.updateTable("share_offers").set({ status: "returned", decided_at: new Date() }).where("id", "=", row.id).execute();
    const src = row.source as Source | null;
    if (!src) return;
    if (isRecord(src)) {
      if (!(await stillHeld(src))) {
        injectedFailure(src.org_id, "bring-back");
        const r = await bringBack(src.org_id, null, src.kind, [src.id]);
        if (!r.ok) throw new Error(r.error);
      }
    } else {
      await intake().restore(src.org_id, src.inbox_id);
    }
  });
}


// PERMANENT RECONCILE: the offer owns its answer until the receiving copy and source cleanup acknowledge it.
// BORN WITH: decideOffer writes decision_intent before delivering the answer.
export async function recoverOfferAnswers(orgId: string): Promise<void> {
 let cursor: string | null = null;
 for (;;) {
  let query = meta.selectFrom("share_offers as o").innerJoin("share_links as l", "l.id", "o.link_id")
   .select("o.id").where("l.org_id", "=", orgId).where("o.decision_intent", "is not", null).orderBy("o.id").limit(100);
  if (cursor) query = query.where("o.id", ">", cursor);
  const rows = await query.execute();
  for (const row of rows) {
   try {
    await platform().exclusive.serial(`share-answer:${row.id}`, async () => {
     const current = await meta.selectFrom("share_offers").select("decision_intent").where("id", "=", row.id).executeTakeFirst();
     if (!current?.decision_intent) return;
     const result = await deliverOfferAnswer(row.id);
     if (!result.ok) throw new Error(result.error);
    });
   } catch (error) { platform().health.notePassFailure("platform.offer-answers", `${orgId}:${row.id}`, error); }
  }
  if (rows.length < 100) return;
  cursor = rows[rows.length - 1]!.id;
 }
}
