// "Message someone" (#6070): an automation tells a person something, most
// often that a thing ran out and needs buying. A member is told through
// their own notification channels, as they set them up for "A message from
// an automation", so nothing new is needed and nothing reaches them that
// they did not choose. The words may use the record's fields; the wire
// engine fills them before the handler runs.
//
// Someone on the People list who is not a member (a partner, a shop) is
// emailed, or texted when the wire says so, only by a wire, only through the
// workspace's own sender (its email provider, its Twilio account), and only
// once an owner or admin allowed it (platform outboundEmail.sendAutomated,
// which holds the limits and the stop link). A wire that could not do that
// is refused when it is saved, with the reason.

import { platform, type ActionInvokeContext } from "@cobblr/platform-contract";
import { ASSIGNEE_RECIPIENT, HOUSEHOLD_RECIPIENT, isRecipientRole } from "@cobblr/platform-contract/recipients";

export const MESSAGE_EVENT = "core-notifications.message";

/** The words when the wire gives none. */
export function defaultMessage(name: string | null | undefined): string {
  const n = (name ?? "").trim();
  return n ? `${n} is used up. Could you get more?` : "Something is used up. Could you get more?";
}

/** Called once when the module's api loads. */
export function registerMessageSomeone(): void {
  platform().actions.registerHandler("core-notifications.message-someone", async (ctx) => messageSomeone(ctx, ctx.entity ?? null));
  // A wire to someone outside the workspace is refused when it is saved,
  // with the reason, while the workspace cannot message outside it.
  platform().actions.registerWireCheck("core-notifications:message-someone", async ({ orgId, args }) => {
    const to = typeof args.to === "string" ? args.to.trim() : "";
    if (!to || /\{\{/.test(to) || isRecipientRole(to)) return null;
    if (await platform().accounts.userForPerson(orgId, to)) return null;
    return platform().outboundEmail.automatedRefusal(orgId, args.via === "text" ? "text" : "email");
  });
}

/** The record's picture, only when the wire asks for it, the record has one and
 *  the wire's author may read it. The platform decides what a channel does
 *  with it (platform().notifications.dispatch, sendAutomated). */
function pictureFor(ctx: ActionInvokeContext, record: { image_path?: string; title: string } | null): { path: string; alt: string } | undefined {
  const on = ctx.args?.with_picture === true || ctx.args?.with_picture === "true";
  if (!on || !record?.image_path || ctx.wire?.hiddenFields?.includes("image_path")) return undefined;
  return { path: record.image_path, alt: record.title };
}

/** Where the message takes the reader: the record's own page, else the address
 *  the platform gives a record of that kind (a task has none of its own detail
 *  page, but it has an address). Only a message about no record, or one that is
 *  gone, has nowhere to go (#9995: overdue-task messages opened the dashboard). */
async function linkOf(ctx: ActionInvokeContext, entity: ActionInvokeContext["entity"] | null, detailUrl: string | undefined): Promise<{ link_url: string } | { no_link_reason: string }> {
  if (detailUrl) return { link_url: detailUrl };
  const address = entity ? await platform().entities.recordAddressForEntity(ctx.orgId, entity.kind, entity.id).catch(() => undefined) : undefined;
  return address ? { link_url: address } : { no_link_reason: "a message about no record, or one that is gone" };
}

async function messageSomeone(ctx: ActionInvokeContext, entity: ActionInvokeContext["entity"] | null): Promise<unknown> {
  const args = ctx.args ?? {};
  const to = typeof args.to === "string" ? args.to.trim() : "";
  if (!to) return { ok: false, error: "who should get the message? pick a person" };
  const record = entity ? await platform().entities.lookup(ctx.orgId, entity.kind, entity.id).catch(() => null) : null;
  const picture = pictureFor(ctx, record);
  const said = typeof args.message === "string" && args.message.trim() ? args.message.trim() : defaultMessage(record?.title);
  // A role, not a person: whoever the event says has the record (the whole
  // household when nobody does, or they have no account to tell), or everyone.
  if (isRecipientRole(to)) {
    const named = to === ASSIGNEE_RECIPIENT ? ctx.event?.payload?.assigneeUserId : null;
    const toIds = typeof named === "string" && named ? [named] : to === HOUSEHOLD_RECIPIENT || to === ASSIGNEE_RECIPIENT ? await platform().notifications.orgMemberIds(ctx.orgId) : [];
    for (const userId of toIds) {
      // dispatch-per-row-ok: one message to each of its recipients, never one per record
      await platform().notifications.dispatch({
        orgId: ctx.orgId,
        userId,
        eventType: MESSAGE_EVENT,
        message: said.slice(0, 500),
        module: "core-notifications",
        ...(picture ? { picture } : {}),
        ...(entity ? { entityType: entity.kind, entityId: entity.id } : {}),
        ...(await linkOf(ctx, entity, record?.detailUrl)),
      });
    }
    return { ok: true, summary: `Told ${toIds.length === 1 ? "one person" : `${toIds.length} people`}: ${said.slice(0, 120)}`, activity_label: "Messaged someone" };
  }
  const userId = await platform().accounts.userForPerson(ctx.orgId, to);
  if (!userId) {
    // Outside the workspace: only an automation, through the workspace's own
    // sender, within its limits (the platform's one door for it).
    if (!ctx.wire) return { ok: false, error: "a message to someone outside this workspace is sent only by an automation on an event" };
    const sent = await platform().outboundEmail.sendAutomated(ctx.orgId, {
      wireId: ctx.wire.id,
      personId: to,
      text: said.slice(0, 2000),
      record: entity ? { kind: entity.kind, id: entity.id, title: record?.title ?? null } : null,
      replyLink: args.reply_link === true || args.reply_link === "true",
      via: args.via === "text" ? "text" : "email",
      ...(picture && args.via !== "text" ? { picture } : {}),
    });
    if (!sent.ok) return sent.status === "stopped" || sent.status === "held" ? { ok: true, skipped: sent.reason } : { ok: false, error: sent.reason };
    return { ok: true, summary: `${args.via === "text" ? "Texted" : "Emailed"} ${sent.name}: ${said.slice(0, 120)}`, activity_label: "Messaged someone" };
  }
  const name = (await platform().accounts.displayNames(ctx.orgId, [userId]))[userId] ?? "them";
  await platform().notifications.dispatch({
    orgId: ctx.orgId,
    userId,
    eventType: MESSAGE_EVENT,
    message: said.slice(0, 500),
    module: "core-notifications",
    ...(picture ? { picture } : {}),
    ...(entity ? { entityType: entity.kind, entityId: entity.id } : {}),
    ...(await linkOf(ctx, entity, record?.detailUrl)),
  });
  return { ok: true, summary: `Told ${name}: ${said.slice(0, 120)}`, activity_label: "Messaged someone" };
}
