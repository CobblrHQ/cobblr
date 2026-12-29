// "Stop this job": a person stops a job, with why and optionally until when, and says who may lift
// it. The rules live here, over a small store, so the tests run them without a database and the
// routes, the actions and every path that would start the job end in the same answer.
//
// It is NOT the sales stock reservation (sales_orders.held_at / hold_until): that sets stock aside
// for a draft quote and stays as it is. A stop is about the work.

export type WhoMayLift = "anyone" | "admin" | "stopper";
export const WHO_MAY_LIFT: readonly WhoMayLift[] = ["anyone", "admin", "stopper"];
export const MOST_WHY = 500;

export interface StopRow {
  id: string;
  build_id: string;
  why: string;
  /** YYYY-MM-DD, the day it lets go by itself; null = until lifted. */
  until_date: string | null;
  who_may_lift: WhoMayLift;
  stopped_by: string | null;
  stopped_at: Date;
  lifted_at: Date | null;
  lifted_by: string | null;
  lifted_note: string | null;
}

export interface StopStore {
  /** The stop in force on this job today, or null. */
  inForce(buildId: string, today: string): Promise<StopRow | null>;
  /** Close any stop that has lapsed on its date, so a new one can be made. */
  expire(buildId: string, today: string, at: Date): Promise<void>;
  /** Null when the job already has a stop in force (the one-open rule is the database's). */
  insert(row: { build_id: string; why: string; until_date: string | null; who_may_lift: WhoMayLift; stopped_by: string | null; at: Date }): Promise<StopRow | null>;
  lift(id: string, by: { user: string | null; at: Date; note: string | null }): Promise<StopRow | null>;
}

export type Refused = { ok: false; status: 404 | 403 | 409 | 422; code: string; message: string; stop?: StopRow };
export type Moved = { ok: true; stop: StopRow };

const text = (v: unknown, most: number): string => (typeof v === "string" ? v.trim().replace(/\s+/g, " ").slice(0, most) : "");

/** The day in a time zone, YYYY-MM-DD. */
export function dayIn(zone: string | null | undefined, now: Date): string {
  try {
    const p = new Intl.DateTimeFormat("en-CA", { timeZone: zone || "UTC", year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
    return p;
  } catch {
    return now.toISOString().slice(0, 10);
  }
}

/** Whether a stop is in force on `today`: not lifted, and its day has not come. */
export function inForce(s: Pick<StopRow, "lifted_at" | "until_date">, today: string): boolean {
  return !s.lifted_at && (!s.until_date || s.until_date > today);
}

export async function stopJob(store: StopStore, a: { buildId: string; why: unknown; until?: unknown; whoMayLift?: unknown; by: string | null; today: string; now: Date }): Promise<Moved | Refused> {
  const why = text(a.why, MOST_WHY);
  if (!why) return { ok: false, status: 422, code: "why_needed", message: "Say why the job is stopped, so the next person knows." };
  const until = typeof a.until === "string" && a.until.trim() ? a.until.trim().slice(0, 10) : null;
  if (until && !/^\d{4}-\d{2}-\d{2}$/.test(until)) return { ok: false, status: 422, code: "bad_until", message: "Say the day it lets go as a date (2026-12-28), or leave it empty to stop it until someone lifts it." };
  if (until && until <= a.today) return { ok: false, status: 422, code: "until_in_the_past", message: "The day it lets go has to be after today." };
  const who = a.whoMayLift === undefined || a.whoMayLift === null || a.whoMayLift === "" ? "anyone" : (a.whoMayLift as WhoMayLift);
  if (!WHO_MAY_LIFT.includes(who)) return { ok: false, status: 422, code: "bad_who_may_lift", message: "Who may lift it is anyone, admin or stopper (only the person who stopped it, and an admin)." };
  await store.expire(a.buildId, a.today, a.now);
  const made = await store.insert({ build_id: a.buildId, why, until_date: until, who_may_lift: who, stopped_by: a.by, at: a.now });
  if (made) return { ok: true, stop: made };
  const open = await store.inForce(a.buildId, a.today);
  return { ok: false, status: 409, code: "already_stopped", message: `This job is already stopped: ${open?.why ?? "a stop is in force"}. Lift that one first.`, ...(open ? { stop: open } : {}) };
}

/** Whether this person may lift this stop. An admin may always; otherwise it is what the stop said. */
export function mayLift(stop: Pick<StopRow, "who_may_lift" | "stopped_by">, who: { userId: string | null; admin: boolean }): boolean {
  if (who.admin) return true;
  if (stop.who_may_lift === "anyone") return true;
  if (stop.who_may_lift === "stopper") return !!who.userId && who.userId === stop.stopped_by;
  return false;
}

export async function liftStop(store: StopStore, a: { buildId: string; stopId?: unknown; note?: unknown; by: string | null; admin: boolean; today: string; now: Date }): Promise<Moved | Refused> {
  const stop = await store.inForce(a.buildId, a.today);
  if (!stop) return { ok: false, status: 409, code: "not_stopped", message: "This job is not stopped." };
  if (a.stopId !== undefined && stop.id !== a.stopId) return { ok: false, status: 409, code: "stop_changed", message: "That stop is no longer open. The current stop was left alone." };
  if (!mayLift(stop, { userId: a.by, admin: a.admin })) {
    return { ok: false, status: 403, code: "may_not_lift", message: `${liftersSentence(stop, {})} A stop is lifted by ${stop.who_may_lift === "admin" ? "an admin" : "the person who stopped it, or an admin"}.`, stop };
  }
  const lifted = await store.lift(stop.id, { user: a.by, at: a.now, note: text(a.note, 300) || null });
  if (!lifted) return { ok: false, status: 409, code: "not_stopped", message: "This job is not stopped." };
  return { ok: true, stop: lifted };
}

/** Who can lift it, in words. */
export function liftersSentence(s: Pick<StopRow, "who_may_lift" | "stopped_by">, names: Record<string, string>): string {
  if (s.who_may_lift === "anyone") return "Anyone who works here can lift it.";
  if (s.who_may_lift === "admin") return "An admin can lift it.";
  const by = s.stopped_by ? names[s.stopped_by] : null;
  return `${by ?? "The person who stopped it"} or an admin can lift it.`;
}

const DAY = new Intl.DateTimeFormat("en-GB", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" });
const dayWords = (iso: string) => DAY.format(new Date(`${iso.slice(0, 10)}T12:00:00Z`)).replace(",", "");

/** "Stopped: the customer asked (by Ada, since Mon 14 Dec, until Mon 28 Dec)." The one sentence every screen says. */
export function stopSentence(s: Pick<StopRow, "why" | "stopped_at" | "stopped_by" | "until_date">, names: Record<string, string>): string {
  const by = s.stopped_by ? names[s.stopped_by] : null;
  const since = DAY.format(s.stopped_at).replace(",", "");
  return `Stopped: ${s.why.replace(/[.\s]+$/, "")} (${by ? `by ${by}, ` : ""}since ${since}${s.until_date ? `, until ${dayWords(s.until_date)}` : ""}).`;
}

export interface Stop {
  id: string;
  build_id: string;
  why: string;
  until: string | null;
  who_may_lift: WhoMayLift;
  who_may_lift_sentence: string;
  stopped_by: { id: string | null; name: string | null };
  stopped_at: string;
  in_force: boolean;
  lifted_at: string | null;
  lifted_by: { id: string | null; name: string | null } | null;
  lifted_note: string | null;
  sentence: string;
}

export function toStop(row: StopRow, names: Record<string, string>, today: string): Stop {
  const who = (id: string | null) => ({ id, name: (id && names[id]) || null });
  return {
    id: row.id,
    build_id: row.build_id,
    why: row.why,
    until: row.until_date,
    who_may_lift: row.who_may_lift,
    who_may_lift_sentence: liftersSentence(row, names),
    stopped_by: who(row.stopped_by),
    stopped_at: row.stopped_at.toISOString(),
    in_force: inForce(row, today),
    lifted_at: row.lifted_at?.toISOString() ?? null,
    lifted_by: row.lifted_at ? who(row.lifted_by) : null,
    lifted_note: row.lifted_note,
    sentence: stopSentence(row, names),
  };
}
