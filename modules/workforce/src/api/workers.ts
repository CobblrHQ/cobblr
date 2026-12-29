import { workerSession } from "@cobblr/platform-contract/worker-session";
// Workers, their PINs and skills, and who is at the station.
//
// pin_hash never leaves this file: every answer is built field by field
// (publicWorker), and history entries get the same treatment. No row history
// writer and no deleted-record snapshot for workers, because both copy whole rows.
import { platform } from "@cobblr/platform-contract";
import { sql, type Selectable } from "kysely";
import { z } from "zod";
import type { WorkersTable } from "../db.js";
import { PIN_PATTERN, hashPin, verifyPin } from "../pin.js";
import { skillAnswer, currentSkills } from "../skills.js";
import {
  blankAsAbsent, blankAsNull, dayWords, done, isForeignKeyViolation, read, refuse, text, today, uniqueViolation, uuid,
  type Actor, type Db, type Outcome,
} from "./shared.js";

export type WorkerRow = Selectable<WorkersTable>;

export function publicWorker(row: WorkerRow, actor: Pick<Actor, "admin">) {
  return {
    id: row.id,
    name: row.name,
    employee_no: row.employee_no,
    person_id: row.person_id,
    ...(actor.admin ? { badge_code: row.badge_code } : {}),
    has_pin: row.pin_hash != null,
    user_id: row.user_id,
    crew_id: row.crew_id,
    shift_id: row.shift_id,
    default_pay_code_id: row.default_pay_code_id,
    active: row.active,
    notes: row.notes,
    metadata: row.metadata as Record<string, unknown>,
    created_at: row.created_at,
  };
}

const optionalRef = blankAsNull(uuid.nullable()).optional();
const optionalText = (max: number) => blankAsNull(z.string().trim().max(max).nullable()).optional();

export const WorkerCreate = z.object({
  /** A person already on the workspace's list, or a name to add there: the worker is that person. */
  person_id: blankAsAbsent(uuid.optional()),
  name: blankAsAbsent(text(200).optional()),
  /** A name already on the people list is that person, unless this says it is another one with the same name. */
  another_person: z.boolean().optional(), // none-refused-ok: absent means the name is taken to be the person already listed
  employee_no: optionalText(60),
  badge_code: optionalText(200),
  user_id: optionalRef,
  crew_id: optionalRef,
  shift_id: optionalRef,
  default_pay_code_id: optionalRef,
  active: z.boolean().optional(),
  notes: optionalText(4000),
  metadata: z.record(z.unknown()).optional(),
});
export const WorkerUpdate = WorkerCreate.omit({ another_person: true }).partial();

const jsonb = (v: unknown) => sql`${JSON.stringify(v ?? {})}::jsonb`;

function takenRefusal(err: unknown): Outcome<never> {
  const constraint = uniqueViolation(err);
  if (constraint === "workforce_workers_employee_no_unique") return refuse("Another worker already has that employee number.", 409);
  if (constraint === "workforce_workers_badge_unique") return refuse("Another worker already has that badge.", 409);
  if (constraint === "workforce_workers_user_unique") return refuse("Another worker is already linked to that login.", 409);
  if (isForeignKeyViolation(err)) return refuse("That crew, shift or pay code is gone.");
  throw err;
}

/** A change to the history, never carrying a badge code. */
const forHistory = (data: Record<string, unknown>) => ({ ...data, ...("badge_code" in data ? { badge_code: "changed" } : {}) });

/** Every worker's name is what the People list says now. Cheap when nothing was renamed: one list, no writes. */
export async function syncWorkerNames(db: Db, orgId: string): Promise<void> {
  const linked = await db.selectFrom("workforce_workers").select(["id", "name", "person_id"]).where("person_id", "is not", null).execute();
  if (!linked.length) return;
  const names = await platform().accounts.personNames(orgId, linked.map((w) => w.person_id!));
  for (const w of linked) {
    const now = names[w.person_id!]?.replace(/ \(left\)$/, "");
    if (now && now !== w.name) await db.updateTable("workforce_workers").set({ name: now, updated_at: new Date() }).where("id", "=", w.id).execute();
  }
}

export async function createWorker(db: Db, orgId: string, input: z.output<typeof WorkerCreate>, actor: Actor) {
  const { person_id, name, another_person, ...rest } = input;
  let person: { id: string; name: string; user_id: string | null } | undefined;
  if (person_id) {
    person = (await platform().accounts.listPeople(orgId)).find((p) => p.id === person_id);
    if (!person) return refuse("That person is not on the people list.", 404);
    if (await db.selectFrom("workforce_workers").select("id").where("person_id", "=", person_id).executeTakeFirst()) return refuse(`${person.name} is already a worker.`, 409);
  } else if (!name) {
    return refuse("Pick a person from the people list, or give a name to add.", 400);
  } else if (!another_person) {
    const same = (await platform().accounts.listPeople(orgId)).filter((p) => p.name.trim().toLowerCase() === name.trim().toLowerCase());
    const listed = same.length ? (await db.selectFrom("workforce_workers").select("person_id").where("person_id", "in", same.map((p) => p.id)).execute()).map((r) => r.person_id) : [];
    const open = same.find((p) => !listed.includes(p.id));
    if (same.length) {
      return refuse(open
        ? `${open.name} is already on the people list. Add that person as a worker with person_id ${open.id}, or send another_person: true if this is someone else with the same name.`
        : `Everyone named ${name} on the people list is already a worker. Send another_person: true if this is someone else with the same name.`, 409);
    }
  }
  try {
    const row = await platform().activity.transaction(orgId, db, async (trx, log) => {
      let row = await trx.insertInto("workforce_workers").values({ ...rest, name: person?.name ?? name!, person_id: person?.id ?? null, user_id: rest.user_id ?? person?.user_id ?? null, metadata: jsonb(rest.metadata) as never }).returningAll().executeTakeFirstOrThrow();
      // The People list is outside this transaction: a new name goes on it only once the worker was taken.
      if (!person) {
        person = await platform().accounts.addPerson(orgId, name!);
        row = await trx.updateTable("workforce_workers").set({ name: person.name, person_id: person.id }).where("id", "=", row.id).returningAll().executeTakeFirstOrThrow();
      }
      await log({ orgId, userId: actor.userId, action: "worker_created", ref: { module: "workforce", entityType: "worker", entityId: row.id }, diff: { name: row.name } });
      return row;
    });
    return done(publicWorker(row, actor), `Added ${row.name}.`);
  } catch (err) {
    return takenRefusal(err);
  }
}

export async function updateWorker(db: Db, orgId: string, id: string, input: z.output<typeof WorkerUpdate>, actor: Actor) {
  const before = await db.selectFrom("workforce_workers").selectAll().where("id", "=", id).executeTakeFirst();
  if (!before) return refuse("Worker not found.", 404);
  const { metadata, name, person_id, ...rest } = input;
  if (person_id && person_id !== before.person_id) return refuse(`${before.name} stays the person they were added as. Add the other person as a worker of their own.`, 409);
  if (name && before.person_id && name !== before.name) return refuse(`${before.name} is on the people list under that name. Rename them there and it changes here too.`, 409);
  const patch: Record<string, unknown> = { ...rest, ...(name && !before.person_id ? { name } : {}), updated_at: new Date() };
  if (metadata !== undefined) patch.metadata = platform().db.mergeJsonb("metadata", metadata);
  try {
    const row = await platform().activity.transaction(orgId, db, async (trx, log) => {
      const row = await trx.updateTable("workforce_workers").set(patch).where("id", "=", id).returningAll().executeTakeFirstOrThrow();
      const { pin_hash: _pin, badge_code: _badge, ...safeBefore } = before;
      await log({ orgId, userId: actor.userId, action: "worker_updated", ref: { module: "workforce", entityType: "worker", entityId: id }, diff: forHistory(input), before: safeBefore });
      return row;
    });
    return done(publicWorker(row, actor), `Saved ${row.name}.`);
  } catch (err) {
    return takenRefusal(err);
  }
}

/** A worker with hours on file is kept (payroll needs them) and made inactive. */
export async function deleteWorker(db: Db, orgId: string, id: string, actor: Actor): Promise<Outcome<{ deleted: boolean; deactivated: boolean }>> {
  const row = await db.selectFrom("workforce_workers").select(["id", "name"]).where("id", "=", id).executeTakeFirst();
  if (!row) return refuse("Worker not found.", 404);
  const history =
    (await db.selectFrom("workforce_clock_entries").select("id").where("worker_id", "=", id).limit(1).executeTakeFirst()) ??
    (await db.selectFrom("workforce_operation_time").select("id").where("worker_id", "=", id).limit(1).executeTakeFirst());
  if (!history) {
    try {
      await platform().activity.transaction(orgId, db, async (trx, log) => {
        await trx.deleteFrom("workforce_workers").where("id", "=", id).execute();
        await log({ orgId, userId: actor.userId, action: "worker_deleted", ref: { module: "workforce", entityType: "worker", entityId: id }, diff: { name: row.name } });
      });
      return done({ deleted: true, deactivated: false }, `Deleted ${row.name}.`);
    } catch (err) {
      // Somebody clocked them in between the look and the delete.
      if (!isForeignKeyViolation(err)) throw err;
    }
  }
  await db.updateTable("workforce_workers").set({ active: false, updated_at: new Date() }).where("id", "=", id).execute();
  return done({ deleted: false, deactivated: true }, `${row.name} has hours on file, so they were made inactive and not deleted.`);
}

// ── PIN ────────────────────────────────────────────────────────────────────
export const SetPin = z.object({ worker_id: uuid, pin: z.coerce.string().regex(PIN_PATTERN, "A PIN is 4 to 8 digits.") });

export async function setPin(db: Db, orgId: string, input: unknown, actor: Actor) {
  const r = read(SetPin, input);
  if ("refusal" in r) return r.refusal;
  const hash = await hashPin(r.value.pin);
  const row = await platform().activity.transaction(orgId, db, async (trx, log) => {
    const row = await trx.updateTable("workforce_workers").set({ pin_hash: hash, updated_at: new Date() }).where("id", "=", r.value.worker_id).returning(["id", "name"]).executeTakeFirst();
    if (row) await log({ orgId, userId: actor.userId, action: "worker_pin_set", ref: { module: "workforce", entityType: "worker", entityId: row.id }, diff: { name: row.name } });
    return row;
  });
  if (!row) return refuse("Worker not found.", 404);
  return done({ worker_id: row.id, has_pin: true }, `Set a PIN for ${row.name}.`);
}

// ── who is this ────────────────────────────────────────────────────────────
export const Credentials = z.object({
  badge: blankAsAbsent(z.coerce.string().trim().max(200).optional()),
  employee_no: blankAsAbsent(z.coerce.string().trim().max(60).optional()),
  pin: blankAsAbsent(z.coerce.string().max(20).optional()),
});

export const PIN_TRIES = 5;
export const PIN_WINDOW_MINUTES = 15;
/** One sentence for every way of not matching, so it does not say which part was wrong. */
export const NOT_RECOGNISED = "Those sign-in details don't match a worker who can clock in.";

/** The worker behind a badge, or an employee number with its PIN. */
export async function workerByCredentials(db: Db, input: z.output<typeof Credentials>): Promise<{ worker: WorkerRow } | { refusal: Outcome<never> }> {
  const no = { refusal: refuse(NOT_RECOGNISED, 401) };
  if (input.badge) {
    const worker = await db.selectFrom("workforce_workers").selectAll()
      .where(sql<boolean>`lower(btrim(badge_code)) = lower(btrim(${input.badge}))`).where("active", "=", true).executeTakeFirst();
    return worker ? { worker } : no;
  }
  if (!input.employee_no) return { refusal: refuse("Scan a badge, or give an employee number and PIN.", 400) };

  // Every try is written down BEFORE it is judged, so a burst of parallel
  // guesses cannot all slip under the limit. A right PIN takes its row back.
  const key = input.employee_no.toLowerCase();
  const attempt = await db.insertInto("workforce_pin_failures").values({ employee_key: key }).returning("id").executeTakeFirstOrThrow();
  const recent = await db.selectFrom("workforce_pin_failures").select((eb) => eb.fn.countAll().as("n"))
    .where("employee_key", "=", key).where(sql<boolean>`failed_at > now() - make_interval(mins => ${PIN_WINDOW_MINUTES})`).executeTakeFirstOrThrow();
  if (Number(recent.n) > PIN_TRIES) {
    await db.deleteFrom("workforce_pin_failures").where("id", "=", attempt.id).execute();
    return { refusal: refuse(`Too many wrong tries for that employee number. Wait ${PIN_WINDOW_MINUTES} minutes and try again.`, 429) };
  }
  const worker = await db.selectFrom("workforce_workers").selectAll()
    .where(sql<boolean>`lower(btrim(employee_no)) = ${key}`).executeTakeFirst();
  const right = await verifyPin(input.pin ?? "", worker?.pin_hash);
  if (!right || !worker?.active) return no;
  await db.deleteFrom("workforce_pin_failures").where("id", "=", attempt.id).execute();
  await db.deleteFrom("workforce_pin_failures").where(sql<boolean>`failed_at < now() - interval '1 day'`).execute();
  return { worker };
}

export async function identify(db: Db, orgId: string, input: unknown, userId: string | null = null) {
  await syncWorkerNames(db, orgId);
  const r = read(Credentials, input);
  if ("refusal" in r) return r.refusal;
  const found = await workerByCredentials(db, r.value);
  if ("refusal" in found) return found.refusal;
  const w = found.worker;
  const crew = w.crew_id ? await db.selectFrom("workforce_crews").select("name").where("id", "=", w.crew_id).executeTakeFirst() : null;
  const skills = currentSkills(await skillsOf(db, w.id), await today(orgId));
  const open = await db.selectFrom("workforce_clock_entries").select("clocked_in_at").where("worker_id", "=", w.id).where("clocked_out_at", "is", null).executeTakeFirst();
  return done({ worker: { id: w.id, worker_session: workerSession(orgId, userId, w.id), name: w.name, crew: crew?.name ?? null, skills, clocked_in_at: open?.clocked_in_at ?? null } }, `This is ${w.name}.`);
}

// ── skills ─────────────────────────────────────────────────────────────────
export async function skillsOf(db: Db, workerId: string) {
  return db.selectFrom("workforce_skills")
    .select(["id", "worker_id", "skill", "notes",
      sql<string | null>`to_char(issued_on, 'YYYY-MM-DD')`.as("issued_on"),
      sql<string | null>`to_char(expires_on, 'YYYY-MM-DD')`.as("expires_on")])
    .where("worker_id", "=", workerId).orderBy("skill").execute();
}

const day = blankAsNull(z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "A date is YYYY-MM-DD.").nullable()).optional();
export const AddSkill = z.object({ worker_id: uuid, skill: text(120), issued_on: day, expires_on: day, notes: optionalText(2000) });

/** Adding a skill a worker already has renews it. */
export async function addSkill(db: Db, input: unknown) {
  const r = read(AddSkill, input);
  if ("refusal" in r) return r.refusal;
  const { worker_id, skill, issued_on = null, expires_on = null, notes = null } = r.value;
  const worker = await db.selectFrom("workforce_workers").select("name").where("id", "=", worker_id).executeTakeFirst();
  if (!worker) return refuse("Worker not found.", 404);
  const row = await db.insertInto("workforce_skills").values({ worker_id, skill, issued_on, expires_on, notes })
    .onConflict((oc) => oc.expression(sql`worker_id, lower(skill)`).doUpdateSet({ skill, issued_on, expires_on, notes }))
    .returning("id").executeTakeFirstOrThrow();
  return done({ id: row.id }, `${worker.name} holds ${skill}${expires_on ? ` until ${dayWords(expires_on)}` : ""}.`);
}

export async function removeSkill(db: Db, input: unknown) {
  const r = read(z.object({ skill_id: uuid }), input);
  if ("refusal" in r) return r.refusal;
  const row = await db.deleteFrom("workforce_skills").where("id", "=", r.value.skill_id).returning("skill").executeTakeFirst();
  if (!row) return refuse("That skill is gone.", 404);
  return done({ id: r.value.skill_id }, `Removed ${row.skill}.`);
}

export const CheckSkill = z.object({
  worker_id: blankAsAbsent(uuid.optional()),
  user_id: blankAsAbsent(uuid.optional()),
  skill: text(120),
});

export async function checkSkill(db: Db, orgId: string, input: unknown) {
  const r = read(CheckSkill, input);
  if ("refusal" in r) return r.refusal;
  const { worker_id, user_id, skill } = r.value;
  if (!worker_id && !user_id) return refuse("Say which worker.", 400);
  let q = db.selectFrom("workforce_workers").select(["id", "name", "active"]);
  q = worker_id ? q.where("id", "=", worker_id) : q.where("user_id", "=", user_id!);
  const worker = await q.executeTakeFirst();
  if (!worker) {
    if (worker_id) return refuse("Worker not found.", 404);
    return done({ allowed: false, reason: `Sign in as a worker who holds ${skill}.`, expires_on: null });
  }
  return done(skillAnswer(worker, await skillsOf(db, worker.id), skill, await today(orgId)));
}
