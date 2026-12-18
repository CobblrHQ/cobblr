// A print-update post, kept: the words and the picture, so a post is no longer gone
// from Cobblr the moment Discord has it (CobblrHQ/core#9911). The picture goes to
// the workspace's file store like a timelapse's, and ages out with them.
import type { Kysely } from "kysely";
import type { DigifabDB } from "../../db.js";
import "./db.js";
import { platformFiles, type TimelapseFiles } from "./timelapse/timelapse-store.js";

export async function keepPost(
  db: Kysely<DigifabDB>,
  orgId: string,
  post: { ruleId: string; connectionId: string; serial: string; event: string; title: string; body: string; channel: string | null; photo: Buffer | null },
  files: TimelapseFiles = platformFiles(),
): Promise<void> {
  const photoId = post.photo?.length ? await files.write(orgId, post.photo, { filename: `print-update-${Date.now()}.jpg`, mimeType: "image/jpeg" }, "Timelapses").catch(() => null) : null;
  await db
    .insertInto("digifab_print_posts")
    .values({
      rule_id: post.ruleId, connection_id: post.connectionId, serial: post.serial, event: post.event, title: post.title, body: post.body,
      channel_label: post.channel, photo_file_id: photoId, photo_bytes: photoId && post.photo ? post.photo.length : 0,
    })
    .execute();
}
