// Who a view is for, and who has it sent on a schedule. The routes and the
// assistant's actions both write through here.

import { sql, type Kysely, type Selectable } from "kysely";
import { platform } from "@cobblr/platform-contract";
import { ActionRefusal } from "@cobblr/platform-contract/action-refusal";
import { ORG_ROLES } from "@cobblr/platform-contract/org-roles";
import { curatesViews, roleOf, visibleTo } from "./visibility.js";
import type { CoreViewsDB, ViewsTable } from "./db.js";
import { EVERY, WEEKDAYS, isTimeZone, nextSend, type Every, type Schedule } from "./send-time.js";

/** "everyone", "only-me", or the roles a shared view is for. */
class ReportChanged extends ActionRefusal {
  readonly status = 409;
  readonly code = "report_changed";
}

export type Audience = "everyone" | "only-me" | string[];

export function readAudience(raw: unknown): Audience | { error: string } {
  const words = (Array.isArray(raw) ? raw : String(raw ?? "").split(/[,\n]|\band\b/)).map((w) => String(w).trim().toLowerCase()).filter(Boolean);
  if (words.length === 1 && ["everyone", "all", "workspace"].includes(words[0]!)) return "everyone";
  if (words.length === 1 && ["only-me", "only me", "me", "private"].includes(words[0]!)) return "only-me";
  const roles = words.map((w) => w.replace(/s$/, ""));
  const unknown = roles.filter((r) => !(ORG_ROLES as readonly string[]).includes(r));
  if (!roles.length || unknown.length) return { error: `Say "everyone", "only me", or which roles: ${ORG_ROLES.join(", ")}.` };
  return [...new Set(roles)];
}

export const audienceOf = (v: { owner_user_id: string | null; shared_roles?: string[] | null }): Audience =>
  v.owner_user_id ? "only-me" : !v.shared_roles ? "everyone" : v.shared_roles.length ? v.shared_roles : ORG_ROLES.filter(curatesViews);

export async function setAudience(db: Kysely<CoreViewsDB>, orgId: string, viewId: string, userId: string, audience: Audience, expected?: string) {
  if (expected && Number.isNaN(new Date(expected).getTime())) throw new ReportChanged("That sharing version is not valid. Open the view and try again.");
  let update = db
    .updateTable("core_views_views")
    .set({
      owner_user_id: audience === "only-me" ? userId : null,
      shared_roles: Array.isArray(audience) ? audience : null,
      updated_at: sql<Date>`greatest(clock_timestamp(), updated_at + interval '1 millisecond')`,
    })
    .where("id", "=", viewId)
    .where(visibleTo({ userId, role: await roleOf(orgId, userId) }));
  if (expected) update = update.where(sql<boolean>`date_trunc('milliseconds', updated_at) = ${new Date(expected)}`);
  const row = await update.returningAll().executeTakeFirst();
  if (!row) throw new ReportChanged("This view changed since that action. Open it before changing who it is for.");
  // event-loss-ok: The saved configuration or record is authoritative; this optional change notice may be missed without losing the write.
  await platform().events.emit("core-views.view.updated", { orgId, viewId });
  return row as Selectable<ViewsTable>;
}

export interface SendSetting extends Schedule {
  next_at: Date;
  last_sent_at: Date | null;
  /** Arrived with an imported view: nothing is sent until it is saved. */
  off: boolean;
  last_error: string | null;
}

export async function readSend(db: Kysely<CoreViewsDB>, viewId: string, userId: string): Promise<SendSetting | null> {
  const row = await db.selectFrom("core_views_sends").selectAll().where("view_id", "=", viewId).where("user_id", "=", userId).executeTakeFirst();
  return row ? { every: row.every as Every, on_day: row.on_day, hour: row.hour, time_zone: row.time_zone, next_at: row.next_at, last_sent_at: row.last_sent_at, off: row.off, last_error: row.last_error } : null;
}

/** What a person asked for, as a schedule; null is "stop sending it". */
export function readSchedule(args: { every?: unknown; on_day?: unknown; hour?: unknown; time_zone?: unknown }): Schedule | null | { error: string } {
  const every = String(args.every ?? "").trim().toLowerCase().replace(/^daily$/, "day").replace(/^weekly$/, "week").replace(/^monthly$/, "month");
  if (["off", "never", "stop"].includes(every)) return null;
  if (!(EVERY as readonly string[]).includes(every)) return { error: "Say how often: day, week, month, or off." };
  const hour = args.hour === undefined || args.hour === null || args.hour === "" ? 8 : Number(args.hour);
  if (!Number.isInteger(hour) || hour < 0 || hour > 23) return { error: "The hour is a whole number from 0 to 23." };
  let on_day: number | null = null;
  if (every !== "day") {
    const said = String(args.on_day ?? "").trim().toLowerCase();
    const named = WEEKDAYS.indexOf(said as (typeof WEEKDAYS)[number]);
    on_day = every === "week" && named >= 0 ? named : said === "" ? 1 : Number(said);
    const [low, high] = every === "week" ? [0, 6] : [1, 31];
    if (!Number.isInteger(on_day) || on_day < low || on_day > high) return { error: every === "week" ? "Say a day of the week." : "Say a day of the month, 1 to 31." };
  }
  const time_zone = String(args.time_zone ?? "").trim() || "UTC";
  if (!isTimeZone(time_zone)) return { error: `"${time_zone}" is not a time zone, such as America/Chicago.` };
  return { every: every as Every, on_day, hour, time_zone };
}

/** What the person chose, and nothing the sending itself writes: a report that
 *  went out since is no reason to refuse an Undo. */
export const scheduleStamp = (s: SendSetting | null): string =>
  JSON.stringify(s && [s.every, s.on_day, s.hour, s.time_zone, s.off]);

export async function setSend(db: Kysely<CoreViewsDB>, viewId: string, userId: string, s: (Schedule & { off?: boolean }) | null, expected?: string): Promise<SendSetting | null> {
  return db.transaction().execute(async (trx) => {
    await sql`select pg_advisory_xact_lock(hashtextextended(${viewId + ":" + userId}, 0))`.execute(trx);
    const before = await readSend(trx, viewId, userId);
    if (expected && scheduleStamp(before) !== expected) throw new ReportChanged("Your schedule changed since that action. Open it before changing it again.");
    return writeSend(trx, viewId, userId, s);
  });
}

async function writeSend(db: Kysely<CoreViewsDB>, viewId: string, userId: string, s: (Schedule & { off?: boolean }) | null): Promise<SendSetting | null> {
  if (!s) {
    await db.deleteFrom("core_views_sends").where("view_id", "=", viewId).where("user_id", "=", userId).execute();
    return null;
  }
  const next_at = nextSend(s, new Date());
  await db
    .insertInto("core_views_sends")
    .values({ view_id: viewId, user_id: userId, every: s.every, on_day: s.on_day, hour: s.hour, time_zone: s.time_zone, next_at, last_sent_at: null, off: s.off ?? false })
    .onConflict((oc) => oc.columns(["view_id", "user_id"]).doUpdateSet({ every: s.every, on_day: s.on_day, hour: s.hour, time_zone: s.time_zone, next_at, off: s.off ?? false, last_error: null }))
    .execute();
  return readSend(db, viewId, userId);
}
