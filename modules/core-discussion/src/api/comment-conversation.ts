import type { Kysely } from "kysely";
import type { CoreDiscussionDB } from "../db.js";

export function conversationOfComment(db: Kysely<CoreDiscussionDB>, commentId: string) {
  return db.selectFrom("core_discussion_conversations as v")
    .innerJoin("core_discussion_comments as c", "c.conversation_id", "v.id")
    .selectAll("v").where("c.id", "=", commentId).executeTakeFirst();
}
