// A report as a notice to one person: read as that person, at the moment of
// sending, so it never says more than opening the view would.

import type { Kysely } from "kysely";
import { countOf, platform } from "@cobblr/platform-contract";
import { recordAddress } from "@cobblr/platform-contract/record-address";
import type { CoreViewsDB } from "./db.js";
import { reportQuery, reportSheet, type ReportView } from "./report-file.js";
import { nextSend, type Every } from "./send-time.js";
import { roleOf, visibleTo } from "./visibility.js";

export const REPORT_SENT_EVENT = "core-views.report.sent";
/** A message lists this many rows; the view and its file have the rest. */
const ROWS_IN_A_MESSAGE = 30;

/** Whether record access, where the platform has it, keeps any record of this
 *  view out of the message: from this person, or from leaving the workspace at
 *  all. A notice is written outside their request, so it asks by name. */
export async function keepsRecordsBack(orgId: string, userId: string, view: ReportView, role: string, today: string): Promise<boolean> {
  const access = (platform() as unknown as { recordAccess?: RecordAccess }).recordAccess;
  if (!access) return false;
  const { group_by: _grouped, group_subtotals: _subtotals, ...query } = reportQuery(view, today);
  const selected = await platform().entities.listAll(orgId, view.entity_kind, query, { userId, role }, { cap: 5000 });
  if (!selected.complete || selected.failed || selected.unapplied?.length) return true;
  const ids = selected.items.map((r) => r.id);
  return (await access.hiddenFrom(orgId, userId, ids)).size > 0 || (await access.heldInside(orgId, ids)).size > 0;
}

interface RecordAccess {
  hiddenFrom(orgId: string, userId: string, ids: string[]): Promise<Set<string>>;
  heldInside(orgId: string, ids: string[]): Promise<Set<string>>;
}

export type SendResult = { ok: true; rows: number } | { ok: false; error: string };

export async function sendReportTo(orgId: string, viewId: string, userId: string, idempotencyKey?: string): Promise<SendResult> {
  const role = await roleOf(orgId, userId);
  if (!role) return { ok: false, error: "That person is no longer in this workspace." };
  const db = (await platform().tenants.getDb(orgId)) as Kysely<CoreViewsDB>;
  const view = await db.selectFrom("core_views_views").select(["id", "name", "entity_kind", "config"]).where("id", "=", viewId).where(visibleTo({ userId, role })).executeTakeFirst();
  if (!view) return { ok: false, error: "That view is not one you can open." };
  const today = await platform().accounts.dayFor(userId, {});
  let message: string;
  let rows = 0;
  if (await keepsRecordsBack(orgId, userId, view, role, today)) {
    message = `${view.name}: some records here are restricted, so the rows are not in this message. Open the view to read what you can.`;
  } else {
    const sheet = await reportSheet(orgId, view, { userId, role }, today);
    if (!sheet) return { ok: false, error: "That view's records are not in this workspace any more." };
    rows = sheet.recordCount;
    const line = (cells: ReadonlyArray<unknown>) => cells.map((c) => c ?? "").join(" | ");
    message = [
      `${view.name}${rows ? "" : ": nothing to report"}`,
      ...(rows ? [line(sheet.header), ...sheet.rows.slice(0, ROWS_IN_A_MESSAGE).map(line)] : []),
      ...(rows > ROWS_IN_A_MESSAGE ? [`And ${rows - ROWS_IN_A_MESSAGE} more rows: open the view for all of them.`] : []),
      ...(sheet.complete ? [] : [`This view holds more than one file takes; it was cut off after ${countOf(sheet.recordCount, "row")}.`]),
    ].join("\n");
  }
  // Qualified by the workspace: opened from an email, a bare path lands in the
  // reader's default one.
  const meta = platform().db.meta as unknown as Kysely<{ orgs: { id: string; slug: string } }>;
  const slug = (await meta.selectFrom("orgs").select("slug").where("id", "=", orgId).executeTakeFirst())?.slug;
  const delivery = await platform().notifications.dispatch({ idempotencyKey, private: true, orgId, userId, eventType: REPORT_SENT_EVENT, module: "core-views", message, link_url: slug ? recordAddress(null, slug, `/views/${view.id}`) : "/views" });
  if (!delivery.notificationId && !delivery.deliveredVia.length) return { ok: false, error: "No working notification channel. Check Scheduled reports in notification settings, then save this schedule again." };
  return { ok: true, rows };
}

/** Every schedule that has come due in one workspace. The next time is written
 *  before the send, so a send that fails is not repeated every round. */
export async function sendDueReports(orgId: string, db: Kysely<CoreViewsDB>, now = new Date()): Promise<number> {
  const due = await db.selectFrom("core_views_sends").selectAll().where("next_at", "<=", now).where("off", "=", false).limit(200).execute();
  let sent = 0;
  const stopped = new Map<string, string[]>();
  for (const s of due) {
    const next = nextSend({ every: s.every as Every, on_day: s.on_day, hour: s.hour, time_zone: s.time_zone }, now);
    const claimed = await db.updateTable("core_views_sends").set({ next_at: next }).where("id", "=", s.id).where("next_at", "=", s.next_at).where("off", "=", false).returning("id").executeTakeFirst();
    if (!claimed) continue;
    try {
      const out = await sendReportTo(orgId, s.view_id, s.user_id, `report:${s.id}:${new Date(s.next_at).toISOString()}`);
      if (out.ok) sent++;
      else stopped.set(s.user_id, [...(stopped.get(s.user_id) ?? []), out.error]);
      await db.updateTable("core_views_sends").set({ off: !out.ok, last_error: out.ok ? null : out.error, ...(out.ok ? { last_sent_at: now } : {}) }).where("id", "=", s.id).where("next_at", "=", next).execute();
    } catch {
      await db.updateTable("core_views_sends").set({ last_error: "The report could not be delivered. Check your notification channels. The next scheduled time will try again." }).where("id", "=", s.id).where("next_at", "=", next).execute();
    }
  }
  await notifyStopped(orgId, stopped);
  return sent;
}

async function notifyStopped(orgId: string, stopped: Map<string, string[]>): Promise<void> {
  for (const [userId, errors] of stopped) {
    if (!await roleOf(orgId, userId)) continue;
    // dispatch-per-row-ok: one digest per recipient, never one message per failed schedule.
    // PAGE-LINK: stopped reports may no longer be readable; this digest covers multiple schedules.
    await platform().notifications.dispatch({ orgId, userId, eventType: REPORT_SENT_EVENT, module: "core-views", private: true, message: `Scheduled reports stopped: ${[...new Set(errors)].join(" ")}`, link_url: "/me/notification-channels" });
  }
}
