// Hours and the payroll file. An entry that is still open is never paid: it is
// left out of every total and listed beside them.
import { sql } from "kysely";
import { z } from "zod";
import { addDays, isRealDay } from "@cobblr/platform-contract/day";
import { toCsv } from "@cobblr/platform-contract/csv";
import { computeHours, dayStart, payrollRows, weekStartOf } from "../hours.js";
import { settingsOf } from "./setup.js";
import { syncWorkerNames } from "./workers.js";
import { done, read, refuse, today, workspaceZone, type Db } from "./shared.js";

export const MAX_PERIOD_DAYS = 92;

const day = z.string().refine(isRealDay, "A date is YYYY-MM-DD.");
export const Period = z.object({ from: day, to: day });
/** Hours asked for with no dates are this week: from the day the week starts to today. */
const Asked = z.object({ from: day.optional(), to: day.optional() });

export async function hoursReport(db: Db, orgId: string, input: unknown) {
  await syncWorkerNames(db, orgId);
  const asked = read(Asked, input);
  if ("refusal" in asked) return asked.refusal;
  const now = await today(orgId);
  const week = weekStartOf(now, (await settingsOf(db)).week_starts_on);
  const r = read(Period, { from: asked.value.from ?? (asked.value.to && asked.value.to < week ? asked.value.to : week), to: asked.value.to ?? now });
  if ("refusal" in r) return r.refusal;
  const { from, to } = r.value;
  if (to < from) return refuse("The period ends before it starts.", 400);
  if (addDays(from, MAX_PERIOD_DAYS) <= to) return refuse(`Pick at most ${MAX_PERIOD_DAYS} days.`, 400);

  const zone = await workspaceZone(orgId);
  const settings = await settingsOf(db);
  const overtimeCode = settings.overtime_pay_code_id
    ? await db.selectFrom("workforce_pay_codes").select("code").where("id", "=", settings.overtime_pay_code_id).executeTakeFirst()
    : null;
  // From the start of the week, so weekly overtime sees the whole week.
  const loadFrom = dayStart(weekStartOf(from, settings.week_starts_on), zone);
  const periodStart = dayStart(from, zone);
  const end = dayStart(addDays(to, 1), zone);
  const rows = await db.selectFrom("workforce_clock_entries as e")
    .innerJoin("workforce_workers as w", "w.id", "e.worker_id")
    .leftJoin("workforce_shifts as s", "s.id", "w.shift_id")
    .leftJoin("workforce_pay_codes as p", "p.id", "e.pay_code_id")
    .select(["e.id", "e.worker_id", "e.clocked_in_at", "e.clocked_out_at", "e.pay_code_id", "p.code as pay_code", "s.unpaid_break_minutes", "e.edited_at"])
    .where("e.clocked_in_at", "<", end)
    .where((eb) => eb.or([eb("e.clocked_out_at", "is", null), eb("e.clocked_out_at", ">", loadFrom)]))
    .orderBy("e.clocked_in_at")
    .execute();
  const operations = await db.selectFrom("workforce_operation_time").select(["worker_id", "minutes", "ended_at"])
    .where("ended_at", ">=", periodStart).where("ended_at", "<", end).execute();

  const { days, by_pay_code } = computeHours(
    rows.map((e) => ({ ...e, pay_code: e.pay_code ?? "", unpaid_break_minutes: e.unpaid_break_minutes ?? 0 })),
    operations.map((o) => ({ ...o, minutes: Number(o.minutes) })),
    {
      time_zone: zone,
      daily_overtime_after_minutes: settings.daily_overtime_after_minutes,
      weekly_overtime_after_minutes: settings.weekly_overtime_after_minutes,
      week_starts_on: settings.week_starts_on,
      overtime_pay_code: overtimeCode?.code ?? null,
    },
    from,
    to,
  );

  const people = await db.selectFrom("workforce_workers").select(["id", "name", "employee_no"]).orderBy(sql`lower(name)`).orderBy("id").execute();
  const person = new Map(people.map((p) => [p.id, p]));
  const who = (id: string) => ({ worker: person.get(id)?.name ?? "", employee_no: person.get(id)?.employee_no ?? null });
  const order = new Map(people.map((p, i) => [p.id, i]));
  const byName = <T extends { worker_id: string }>(list: T[]) => [...list].sort((a, b) => order.get(a.worker_id)! - order.get(b.worker_id)!);

  return done({
    from,
    to,
    time_zone: zone,
    days: days.map((d) => ({ ...d, ...who(d.worker_id) })),
    payroll: byName(payrollRows(by_pay_code)).map((p) => ({ ...p, ...who(p.worker_id) })),
    entries: rows
      .filter((e) => !e.clocked_out_at || e.clocked_out_at > periodStart)
      .map((e) => ({ id: e.id, worker_id: e.worker_id, ...who(e.worker_id), clocked_in_at: e.clocked_in_at, clocked_out_at: e.clocked_out_at, pay_code_id: e.pay_code_id, pay_code: e.pay_code, edited_at: e.edited_at })),
    open_entries: rows
      .filter((e) => !e.clocked_out_at)
      .map((e) => ({ entry_id: e.id, worker_id: e.worker_id, ...who(e.worker_id), clocked_in_at: e.clocked_in_at })),
  });
}

export type HoursReport = Extract<Awaited<ReturnType<typeof hoursReport>>, { ok: true }>["data"];

export function payrollCsv(report: Pick<HoursReport, "payroll" | "from" | "to">): string {
  return toCsv(
    ["employee_no", "worker", "pay_code", "regular_hours", "overtime_hours", "total_hours", "from", "to"],
    report.payroll.map((p) => [p.employee_no, p.worker, p.pay_code, p.regular_hours, p.overtime_hours, p.total_hours, report.from, report.to]),
  );
}

/** Who was left out, for a header: percent encoded, since names are not ASCII. */
export function openEntriesHeader(open: HoursReport["open_entries"]): string {
  return open.slice(0, 40).map((e) => encodeURIComponent(`${e.worker} since ${e.clocked_in_at.toISOString()}`)).join(", ") + (open.length > 40 ? `, and ${open.length - 40} more` : "");
}
