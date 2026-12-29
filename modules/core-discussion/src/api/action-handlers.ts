// The invokable side of discussion, so Cobb, MCP and wires reach the same
// conversation the UI writes to rather than a parallel one.
//
// Both handlers READ ctx.entity — they act on the record they were invoked on,
// which is what makes them honestly entity-scoped
// (scripts/lint-entity-action-uses-entity.ts).

import { type Kysely } from "kysely";
import { platform, requireActionEntity } from "@cobblr/platform-contract";
import type { CoreDiscussionDB } from "../db.js";
import { fanOutComment } from "./after-comment.js";
import { REPLY_ELSEWHERE, replyStaysInConversation } from "./reply-target.js";
import { splitEntityKind } from "@cobblr/platform-contract/entity-kind";

let registered = false;

/** `<module>:<type>` → the two halves of the source triple, by the
 *  contract's one split (the kernel's tag seam uses it too), or null for a
 *  kind that is not one. */
function splitKind(kind: string): { source_module: string; source_type: string } | null {
  try {
    const { module, type } = splitEntityKind(kind);
    return { source_module: module, source_type: type };
  } catch {
    return null;
  }
}

/** Same normalisation the HTTP routes do: an instance kind discusses under its
 *  BASE kind, so a record has one conversation however you reached it. */
async function baseSplit(orgId: string, kind: string) {
  let resolved = kind;
  try {
    resolved = await platform().entities.baseKindOf(orgId, kind);
  } catch {
    /* unregistered kinds are still discussable */
  }
  return splitKind(resolved);
}

export function registerDiscussionActionHandlers(): void {
  registerUndos();
  if (registered) return;
  registered = true;

  platform().actions.registerHandler("core-discussion.post-comment", async (ctx) => {
    const entity = requireActionEntity(ctx);
    const args = (ctx.args ?? {}) as { body?: unknown; in_reply_to?: unknown };
    const body = String(args.body ?? "").trim();
    if (!body) return { ok: false, error: "body required" };
    const src = await baseSplit(ctx.orgId, entity.kind);
    // ALLOW-INTERNAL-NOUN: echoes the caller's own word for a kind that is not here; there are no words for it
    if (!src) return { ok: false, error: `no kind of record called "${entity.kind}" here` };

    const db = (await platform().tenants.getDb(ctx.orgId)) as Kysely<CoreDiscussionDB>;
    const inReplyTo = typeof args.in_reply_to === "string" && args.in_reply_to.trim() ? args.in_reply_to.trim() : null;
    if (inReplyTo && !(await replyStaysInConversation(db, { ...src, source_id: entity.id }, inReplyTo))) return { ok: false, error: REPLY_ELSEWHERE };
    const conv = await db
      .insertInto("core_discussion_conversations")
      .values({ ...src, source_id: entity.id })
      .onConflict((oc) => oc.columns(["source_module", "source_type", "source_id"]).doNothing())
      .returning("id")
      .executeTakeFirst();
    const conversationId =
      conv?.id ??
      (
        await db
          .selectFrom("core_discussion_conversations")
          .select("id")
          .where("source_module", "=", src.source_module)
          .where("source_type", "=", src.source_type)
          .where("source_id", "=", entity.id)
          .executeTakeFirstOrThrow()
      ).id;

    const comment = await db
      .insertInto("core_discussion_comments")
      .values({
        conversation_id: conversationId,
        in_reply_to: inReplyTo,
        author_kind: "user",
        author_user_id: ctx.userId ?? null,
        body,
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    // The SAME fan-out the web route runs — mention links, reopening, follows,
    // notifications, the posted event. This door used to insert the row, emit
    // the event, and stop, so a reply sent from Discord saved perfectly and
    // told no one: the person who mentioned you never heard back, and the
    // replier did not start following the thread they had just spoken in.
    await fanOutComment(db, {
      orgId: ctx.orgId,
      conversationId,
      commentId: comment.id,
      body,
      authorUserId: ctx.userId ?? null,
      // The invoke event carries who acted; the Discord door fills it from the
      // presser's account. Every notification path downstream shows a name, so
      // the honest generic beats a blank.
      authorName: ctx.event?.actor?.display_name || "Somebody",
      source: { ...src, source_id: entity.id },
    });
    return { ok: true, comment_id: comment.id };
  });

  platform().actions.registerHandler("core-discussion.resolve-conversation", async (ctx) => {
    const entity = requireActionEntity(ctx);
    const args = (ctx.args ?? {}) as { resolved?: unknown };
    // Default to resolving: "mark this settled" is the ask, and reopening is
    // what posting into it does anyway.
    const resolved = args.resolved === undefined ? true : args.resolved === true;
    const src = await baseSplit(ctx.orgId, entity.kind);
    // ALLOW-INTERNAL-NOUN: echoes the caller's own word for a kind that is not here; there are no words for it
    if (!src) return { ok: false, error: `no kind of record called "${entity.kind}" here` };

    const db = (await platform().tenants.getDb(ctx.orgId)) as Kysely<CoreDiscussionDB>;
    const updated = await db
      .updateTable("core_discussion_conversations")
      .set(
        resolved
          ? { resolved_at: new Date(), resolved_by: ctx.userId ?? null, updated_at: new Date() }
          : { resolved_at: null, resolved_by: null, updated_at: new Date() },
      )
      .where("source_module", "=", src.source_module)
      .where("source_type", "=", src.source_type)
      .where("source_id", "=", entity.id)
      .returning("id")
      .executeTakeFirst();
    if (!updated) return { ok: false, error: "nothing has been said about this yet" };

    if (resolved) {
      // event-loss-ok: Resolving stores the conversation state and sends no reply; this optional resolution notice may be missed.
      await platform().events.emit("core-discussion.conversation.resolved", {
        orgId: ctx.orgId,
        conversation_id: updated.id,
        resolved_by: ctx.userId ?? null,
      });
    }
    return { ok: true, resolved };
  });
}

function registerUndos(): void {
  platform().actions.registerUndo("core-discussion.resolve-conversation", (result, ctx) => {
    const r = result as { ok?: unknown; resolved?: unknown } | null;
    if (!ctx.entity || r?.ok !== true || typeof r.resolved !== "boolean") return null;
    return { action_id: "core-discussion:resolve-conversation", args: { resolved: !r.resolved }, entity_kind: ctx.entity.kind, entity_id: ctx.entity.id };
  });
}
