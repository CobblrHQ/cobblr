// Turning clock entries and operation time into hours per person per LOCAL day.
// Pure: no database, no clock. Everything is whole minutes.
import { addDays, dayIn, instantOnDay, type Day } from "@cobblr/platform-contract/day";

/** The shift's unpaid break comes off an entry only when the entry is longer
 *  than the break plus this: a short call-in is not docked for a meal. */
export const BREAK_NEEDS_MINUTES_BEYOND = 4 * 60;

export interface HoursEntry {
  worker_id: string;
  clocked_in_at: Date;
  /** null while still clocked in: such an entry is never paid. */
  clocked_out_at: Date | null;
  pay_code: string;
  unpaid_break_minutes: number;
}

export interface HoursOperation {
  worker_id: string;
  minutes: number;
  ended_at: Date;
}

export interface HoursRules {
  time_zone: string;
  daily_overtime_after_minutes: number | null;
  weekly_overtime_after_minutes: number | null;
  /** 0 is Sunday. */
  week_starts_on: number;
  /** The pay code overtime is reported under; empty keeps the entry's own. */
  overtime_pay_code: string | null;
}

export interface DayHours {
  worker_id: string;
  day: Day;
  clock_minutes: number;
  operation_minutes: number;
  unaccounted_minutes: number;
  regular_minutes: number;
  overtime_minutes: number;
}

export interface PayCodeHours {
  worker_id: string;
  pay_code: string;
  regular_minutes: number;
  overtime_minutes: number;
}

const minuteOf = (d: Date) => Math.round(d.getTime() / 60_000);

export function weekStartOf(day: Day, weekStartsOn: number): Day {
  const dow = new Date(`${day}T00:00:00Z`).getUTCDay();
  return addDays(day, -((dow - weekStartsOn + 7) % 7));
}

/** The first instant of a day where the workspace is. */
export function dayStart(day: Day, timeZone: string): Date {
  return instantOnDay(day, timeZone, "start")!;
}

interface Segment {
  worker_id: string;
  day: Day;
  start: number;
  minutes: number;
  pay_code: string;
}

/** An entry's paid time, cut at each local midnight. The break comes off the
 *  longest piece first. */
function segmentsOf(e: HoursEntry, timeZone: string): Segment[] {
  if (!e.clocked_out_at) return [];
  const from = minuteOf(e.clocked_in_at);
  const to = minuteOf(e.clocked_out_at);
  const out: Segment[] = [];
  let at = from;
  while (at < to) {
    const day = dayIn(new Date(at * 60_000), timeZone);
    const end = Math.min(to, minuteOf(dayStart(addDays(day, 1), timeZone)));
    out.push({ worker_id: e.worker_id, day, start: at, minutes: end - at, pay_code: e.pay_code });
    at = end;
  }
  let owed = e.unpaid_break_minutes > 0 && to - from > e.unpaid_break_minutes + BREAK_NEEDS_MINUTES_BEYOND ? e.unpaid_break_minutes : 0;
  for (const s of [...out].sort((a, b) => b.minutes - a.minutes)) {
    const take = Math.min(owed, s.minutes);
    s.minutes -= take;
    owed -= take;
  }
  return out;
}

/** Hours per worker per day, and by pay code, for the days `from` to `to`.
 *  Pass every entry from the start of the week holding `from`, so the weekly
 *  threshold sees the whole week. Daily overtime is counted first; weekly
 *  overtime is taken from what was still regular, so no minute counts twice. */
export function computeHours(
  entries: readonly HoursEntry[],
  operations: readonly HoursOperation[],
  rules: HoursRules,
  from: Day,
  to: Day,
): { days: DayHours[]; by_pay_code: PayCodeHours[] } {
  const firstDay = weekStartOf(from, rules.week_starts_on);
  const byWorkerDay = new Map<string, Map<Day, Segment[]>>();
  const worker = (id: string) => {
    let days = byWorkerDay.get(id);
    if (!days) byWorkerDay.set(id, (days = new Map()));
    return days;
  };
  for (const e of entries) {
    for (const s of segmentsOf(e, rules.time_zone)) {
      if (s.day < firstDay || s.day > to) continue;
      const days = worker(s.worker_id);
      days.set(s.day, [...(days.get(s.day) ?? []), s]);
    }
  }
  const opMinutes = new Map<string, number>();
  for (const o of operations) {
    const day = dayIn(o.ended_at, rules.time_zone);
    if (day < from || day > to) continue;
    const key = `${o.worker_id}|${day}`;
    opMinutes.set(key, (opMinutes.get(key) ?? 0) + o.minutes);
    const days = worker(o.worker_id);
    if (!days.has(day)) days.set(day, []);
  }

  const days: DayHours[] = [];
  const codes = new Map<string, PayCodeHours>();
  const addCode = (worker_id: string, pay_code: string, regular: number, overtime: number) => {
    const key = `${worker_id}|${pay_code}`;
    const row = codes.get(key) ?? { worker_id, pay_code, regular_minutes: 0, overtime_minutes: 0 };
    row.regular_minutes += regular;
    row.overtime_minutes += overtime;
    codes.set(key, row);
  };

  for (const [workerId, dayMap] of byWorkerDay) {
    let week = "";
    let regularThisWeek = 0;
    for (const day of [...dayMap.keys()].sort()) {
      const segments = dayMap.get(day)!.sort((a, b) => a.start - b.start);
      const thisWeek = weekStartOf(day, rules.week_starts_on);
      if (thisWeek !== week) {
        week = thisWeek;
        regularThisWeek = 0;
      }
      const clock = segments.reduce((n, s) => n + s.minutes, 0);
      const daily = rules.daily_overtime_after_minutes;
      let regular = daily == null ? clock : Math.min(clock, daily);
      if (rules.weekly_overtime_after_minutes != null) regular = Math.min(regular, Math.max(0, rules.weekly_overtime_after_minutes - regularThisWeek));
      regularThisWeek += regular;
      if (day < from) continue;
      const operation = Math.round(opMinutes.get(`${workerId}|${day}`) ?? 0);
      days.push({
        worker_id: workerId,
        day,
        clock_minutes: clock,
        operation_minutes: operation,
        unaccounted_minutes: clock - operation,
        regular_minutes: regular,
        overtime_minutes: clock - regular,
      });
      // The day's first minutes are its regular ones; what follows is overtime.
      let left = regular;
      for (const s of segments) {
        const reg = Math.min(left, s.minutes);
        left -= reg;
        const over = s.minutes - reg;
        if (reg > 0) addCode(workerId, s.pay_code, reg, 0);
        if (over > 0) addCode(workerId, rules.overtime_pay_code || s.pay_code, 0, over);
      }
    }
  }
  days.sort((a, b) => a.day.localeCompare(b.day) || a.worker_id.localeCompare(b.worker_id));
  return { days, by_pay_code: [...codes.values()].sort((a, b) => a.worker_id.localeCompare(b.worker_id) || a.pay_code.localeCompare(b.pay_code)) };
}

/** Minutes as hundredths of an hour, rounded so the parts add up to the
 *  rounded total (largest remainder). Without this, three 20 minute rows
 *  print 0.33 each and sum to 0.99 of an hour. */
export function hundredthsThatAddUp(minutes: readonly number[]): number[] {
  const exact = minutes.map((m) => (m * 100) / 60);
  const out = exact.map(Math.floor);
  let spare = Math.round(exact.reduce((a, b) => a + b, 0)) - out.reduce((a, b) => a + b, 0);
  const order = exact.map((x, i) => [x - Math.floor(x), i] as const).sort((a, b) => b[0] - a[0] || a[1] - b[1]);
  for (const [, i] of order) {
    if (spare <= 0) break;
    out[i]! += 1;
    spare -= 1;
  }
  return out;
}

export interface PayrollRow {
  worker_id: string;
  pay_code: string;
  regular_hours: string;
  overtime_hours: string;
  total_hours: string;
}

/** One row per worker per pay code, in hours to two places. */
export function payrollRows(byCode: readonly PayCodeHours[]): PayrollRow[] {
  const workers = [...new Set(byCode.map((r) => r.worker_id))];
  return workers.flatMap((id) => {
    const rows = byCode.filter((r) => r.worker_id === id);
    const cells = hundredthsThatAddUp(rows.flatMap((r) => [r.regular_minutes, r.overtime_minutes]));
    return rows.map((r, i) => {
      const regular = cells[i * 2]!;
      const overtime = cells[i * 2 + 1]!;
      const text = (n: number) => (n / 100).toFixed(2);
      return { worker_id: id, pay_code: r.pay_code, regular_hours: text(regular), overtime_hours: text(overtime), total_hours: text(regular + overtime) };
    });
  });
}
