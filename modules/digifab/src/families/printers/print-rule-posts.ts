import { sendDeviceNotice } from "../../device-notice.js";
import type { NoticeTiming } from "../../notice-timing.js";
// A print-update post, kept: the words and the picture, so a post is no longer gone
// from Cobblr the moment Discord has it (CobblrHQ/core#9911). The picture goes to
// the workspace's file store like a timelapse's, and ages out with them.
import { platform } from "@cobblr/platform-contract";
import type { Kysely } from "kysely";
import type { DigifabDB } from "../../db.js";
import "./db.js";
import { MACHINE_KIND } from "./loaded-spools.js";
import { platformFiles, type TimelapseFiles } from "./timelapse/timelapse-store.js";

export async function keepPost(
  db: Kysely<DigifabDB>,
  orgId: string,
  post: { ruleId: string; connectionId: string; serial: string; event: string; title: string; body: string; channel: string | null; photo: Buffer | null },
  files: TimelapseFiles = platformFiles(),
): Promise<string | null> {
  const photoId = post.photo?.length ? await files.write(orgId, post.photo, { filename: `print-update-${Date.now()}.jpg`, mimeType: "image/jpeg" }, "Timelapses").catch(() => null) : null;
  await db
    .insertInto("digifab_print_posts")
    .values({
      rule_id: post.ruleId, connection_id: post.connectionId, serial: post.serial, event: post.event, title: post.title, body: post.body,
      channel_label: post.channel, photo_file_id: photoId, photo_bytes: photoId && post.photo ? post.photo.length : 0,
    })
    .execute();
  return photoId;
}

const told = new Map<string, number>();

/** On a printer from the moment Cobblr sends it: a job reads "sent" until its first poll, and the printer may say it prints before that. */
const ON_THE_PRINTER = ["assigning", "sent", "awaiting-assignment", "printing", "paused"];
const ENDED = ["completed", "failed", "cancelled"];
/** A job's poll can end it while the post is still taking its picture. */
const JUST_ENDED_MS = 3 * 60_000;

/** Is what this printer just did a print Cobblr sent, whose own notice (notify.ts) says it? */
async function cobblrPrintOn(db: Kysely<DigifabDB>, o: { connectionId: string; serial: string; event: string }): Promise<boolean> {
  const over = o.event === "completed" || o.event === "failed";
  const job = await db.selectFrom("digifab_jobs").select("id").where("connection_id", "=", o.connectionId).where("target_device", "=", o.serial)
    .where((eb) => eb.or([
      eb("status", "in", ON_THE_PRINTER as never),
      ...(over ? [eb.and([eb("status", "in", ENDED as never), eb("updated_at", ">", new Date(Date.now() - JUST_ENDED_MS))])] : []),
    ])).executeTakeFirst().catch(() => undefined);
  return !!job;
}

/** The same event in the bell, with the stored picture, for a print Cobblr did not start (one it did has its own notice, notify.ts).
 *  The picture is the post's own stored file, shown from the file store: never the camera's address. Once per print and event. */
export async function noticeOutsidePost(
  db: Kysely<DigifabDB>,
  orgId: string,
  o: { connectionId: string; serial: string; event: string; title: string; photoFileId: string | null; printKey: string | null; timing: NoticeTiming },
): Promise<void> {
  const key = `${o.connectionId}:${o.serial}:${o.printKey ?? ""}:${o.event}`;
  const now = Date.now();
  for (const [k, at] of told) if (now - at > 3_600_000) told.delete(k);
  if (await cobblrPrintOn(db, o)) return;
  // Two rules for one printer post twice; the bell hears once. A lifecycle event is once per print, progress once a minute.
  if (told.has(key) && (o.event !== "progress" || now - told.get(key)! < 60_000)) return;
  told.set(key, now);
  const machineId = (await db.selectFrom("digifab_device_links").select("machine_id").where("connection_id", "=", o.connectionId).where("remote_device_id", "=", o.serial).executeTakeFirst().catch(() => null))?.machine_id;
  const link = machineId ? await platform().entities.recordAddressForEntity(orgId, MACHINE_KIND, machineId).catch(() => undefined) : undefined;
  const members = await platform().notifications.orgMemberIds(orgId).catch(() => [] as string[]);
  await Promise.all(members.map((userId) => sendDeviceNotice({
    timing: o.timing, urgency: o.event === "failed" ? "safety" : "ordinary",
    orgId, userId, eventType: `digifab.print.${o.event}`, message: o.title.slice(0, 256), module: "digifab", entityType: "digifab:printer", entityId: o.serial,
    ...(link ? { link_url: link } : { no_link_reason: "a printer seen on the farm that has no machine record yet" }),
    ...(o.photoFileId ? { picture: { path: `/files/${o.photoFileId}/raw`, alt: "print" } } : {}),
  }).catch(() => {})));
}
