// Crews, shifts, pay codes and the overtime rules.
import { sql } from "kysely";
import { z } from "zod";
import { byName } from "@cobblr/platform-contract/name-order";
import {
  blankAsAbsent, blankAsNull, done, read, refuse, text, uniqueViolation, uuid,
  type Db, type Outcome,
} from "./shared.js";

const id = blankAsAbsent(uuid.optional());
const notes = blankAsNull(z.string().trim().max(2000).nullable()).optional();
const time = blankAsAbsent(z.string().regex(/^([01]\d|2[0-3]):[0-5]\d(:00)?$/, "A time is HH:MM.").optional());
/** An array, or "1,2,3" from a text box. */
const weekdays = z.preprocess(
  (v) => (typeof v === "string" ? v.split(",").map((s) => s.trim()).filter(Boolean) : v),
  z.array(z.coerce.number().int().min(0).max(6)).optional(),
);
const minutes = blankAsAbsent(z.coerce.number().int().min(0).max(1440).optional());

export const SaveCrew = z.object({ id, name: blankAsAbsent(text(120).optional()), notes });
export const SaveShift = z.object({ id, name: blankAsAbsent(text(120).optional()), start_time: time, end_time: time, unpaid_break_minutes: minutes, days: weekdays });
export const SavePayCode = z.object({
  id,
  code: blankAsAbsent(text(30).optional()),
  name: blankAsAbsent(text(120).optional()),
  multiplier: blankAsAbsent(z.coerce.number().min(0).max(100).optional()),
  archived: z.boolean().optional(),
});

const defined = <T extends Record<string, unknown>>(o: T) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;

export async function saveCrew(db: Db, input: unknown): Promise<Outcome> {
  const r = read(SaveCrew, input);
  if ("refusal" in r) return r.refusal;
  const { id, ...fields } = r.value;
  const row = id
    ? await db.updateTable("workforce_crews").set({ ...defined(fields), updated_at: new Date() }).where("id", "=", id).returningAll().executeTakeFirst()
    : fields.name
      ? await db.insertInto("workforce_crews").values({ name: fields.name, notes: fields.notes ?? null }).returningAll().executeTakeFirstOrThrow()
      : null;
  if (row === null) return refuse("A new crew needs a name.", 400);
  if (!row) return refuse("Crew not found.", 404);
  return done(row, `Saved the crew ${row.name}.`);
}

export async function saveShift(db: Db, input: unknown): Promise<Outcome> {
  const r = read(SaveShift, input);
  if ("refusal" in r) return r.refusal;
  const { id, ...fields } = r.value;
  const { name, start_time, end_time } = fields;
  const row = id
    ? await db.updateTable("workforce_shifts").set({ ...defined(fields), updated_at: new Date() }).where("id", "=", id).returningAll().executeTakeFirst()
    : name && start_time && end_time
      ? await db.insertInto("workforce_shifts").values({ ...defined(fields), name, start_time, end_time }).returningAll().executeTakeFirstOrThrow()
      : null;
  if (row === null) return refuse("A new shift needs a name, a start time and an end time.", 400);
  if (!row) return refuse("Shift not found.", 404);
  return done(row, `Saved the shift ${row.name}.`);
}

export async function savePayCode(db: Db, input: unknown): Promise<Outcome> {
  const r = read(SavePayCode, input);
  if ("refusal" in r) return r.refusal;
  const { id, multiplier, ...fields } = r.value;
  const set = defined({ ...fields, multiplier: multiplier === undefined ? undefined : String(multiplier) });
  try {
    const row = id
      ? await db.updateTable("workforce_pay_codes").set({ ...set, updated_at: new Date() }).where("id", "=", id).returningAll().executeTakeFirst()
      : fields.code && fields.name
        ? await db.insertInto("workforce_pay_codes").values({ ...set, code: fields.code, name: fields.name }).returningAll().executeTakeFirstOrThrow()
        : null;
    if (row === null) return refuse("A new pay code needs a code and a name.", 400);
    if (!row) return refuse("Pay code not found.", 404);
    return done(row, `Saved the pay code ${row.code}.`);
  } catch (err) {
    if (uniqueViolation(err) !== null) return refuse("That pay code already exists.", 409);
    throw err;
  }
}

const ById = z.object({ id: uuid });

async function remove(db: Db, table: "workforce_crews" | "workforce_shifts", noun: string, input: unknown): Promise<Outcome> {
  const r = read(ById, input);
  if ("refusal" in r) return r.refusal;
  const row = await db.deleteFrom(table).where("id", "=", r.value.id).returning("name").executeTakeFirst();
  if (!row) return refuse(`That ${noun} is gone.`, 404);
  return done({ id: r.value.id }, `Removed the ${noun} ${row.name}.`);
}
export const removeCrew = (db: Db, input: unknown) => remove(db, "workforce_crews", "crew", input);
export const removeShift = (db: Db, input: unknown) => remove(db, "workforce_shifts", "shift", input);

/** A pay code is retired, never deleted: past hours still name it. */
export async function removePayCode(db: Db, input: unknown): Promise<Outcome> {
  const r = read(ById, input);
  if ("refusal" in r) return r.refusal;
  const row = await db.updateTable("workforce_pay_codes").set({ archived: true, updated_at: new Date() }).where("id", "=", r.value.id).returning("code").executeTakeFirst();
  if (!row) return refuse("That pay code is gone.", 404);
  return done({ id: r.value.id }, `Retired the pay code ${row.code}.`);
}

const threshold = z.preprocess((v) => (v === "" ? null : v), z.union([z.null(), z.coerce.number().int().min(0).max(10_080)]).optional());
export const Settings = z.object({
  daily_overtime_after_minutes: threshold,
  weekly_overtime_after_minutes: threshold,
  week_starts_on: blankAsAbsent(z.coerce.number().int().min(0).max(6).optional()),
  overtime_pay_code_id: blankAsNull(uuid.nullable()).optional(),
});

export function settingsOf(db: Db) {
  return db.selectFrom("workforce_settings").selectAll().where("id", "=", 1).executeTakeFirstOrThrow();
}

export async function updateSettings(db: Db, input: unknown): Promise<Outcome> {
  const r = read(Settings, input);
  if ("refusal" in r) return r.refusal;
  const row = await db.updateTable("workforce_settings").set({ ...defined(r.value), updated_at: new Date() }).where("id", "=", 1).returningAll().executeTakeFirstOrThrow();
  return done(row, "Saved the overtime rules.");
}

export async function setupOf(db: Db) {
  const [crews, shifts, payCodes, settings] = await Promise.all([
    db.selectFrom("workforce_crews").selectAll().orderBy(byName("name")).orderBy("id").execute(),
    db.selectFrom("workforce_shifts").select(["id", "name", "unpaid_break_minutes", "days", sql<string>`to_char(start_time, 'HH24:MI')`.as("start_time"), sql<string>`to_char(end_time, 'HH24:MI')`.as("end_time")]).orderBy(byName("name")).orderBy("id").execute(),
    db.selectFrom("workforce_pay_codes").selectAll().orderBy("code").execute(),
    settingsOf(db),
  ]);
  return { crews, shifts, pay_codes: payCodes, settings };
}
