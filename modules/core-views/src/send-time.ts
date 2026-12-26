// When a scheduled report is next due, in the person's own time zone.

import { addDays, dayIn, instantOnDay } from "@cobblr/platform-contract/day";

export const EVERY = ["day", "week", "month"] as const;
export type Every = (typeof EVERY)[number];
export const WEEKDAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"] as const;

export interface Schedule {
  every: Every;
  /** week: 0 (Sunday) to 6; month: 1 to 31; day: null. */
  on_day: number | null;
  hour: number;
  time_zone: string;
}

export function isTimeZone(zone: string): boolean {
  try {
    new Intl.DateTimeFormat("en", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

/** The first moment after `after` that the schedule names. */
export function nextSend(s: Schedule, after: Date): Date {
  let day = dayIn(after, s.time_zone);
  // Missing month dates use the last day of that month.
  for (let i = 0; i < 63; i++, day = addDays(day, 1)) {
    const weekday = new Date(`${day}T12:00:00Z`).getUTCDay();
    if (s.every === "week" && weekday !== (s.on_day ?? 1)) continue;
    if (s.every === "month" && Number(day.slice(8, 10)) !== Math.min(s.on_day ?? 1, new Date(Date.UTC(Number(day.slice(0, 4)), Number(day.slice(5, 7)), 0)).getUTCDate())) continue;
    const at = wallHour(day, s.hour, s.time_zone);
    if (at.getTime() > after.getTime()) return at;
  }
  throw new Error("no next send for this schedule");
}

export function scheduleWords(s: Schedule): string {
  const at = `${String(s.hour).padStart(2, "0")}:00`;
  if (s.every === "day") return `every day at ${at}`;
  if (s.every === "week") return `every ${WEEKDAYS[s.on_day ?? 1]!.replace(/^./, (c) => c.toUpperCase())} at ${at}`;
  return `on day ${s.on_day ?? 1} of each month at ${at}`;
}

function wallHour(day: string, hour: number, zone: string): Date {
  const start = instantOnDay(day, zone, "start")!;
  const date = new Intl.DateTimeFormat("en-CA", { timeZone: zone });
  const clock = new Intl.DateTimeFormat("en-GB", { timeZone: zone, hourCycle: "h23", hour: "2-digit", minute: "2-digit" });
  // First occurrence on a repeated hour; first available minute after a gap.
  for (let minute = 0; minute < 26 * 60; minute++) {
    const at = new Date(start.getTime() + minute * 60_000);
    if (date.format(at) !== day) break;
    if (clock.format(at) >= `${String(hour).padStart(2, "0")}:00`) return at;
  }
  return new Date(start.getTime() + 24 * 3_600_000);
}
