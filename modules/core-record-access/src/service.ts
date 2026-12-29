// The rules themselves, for the routes and the actions alike.
//
// One asymmetry runs through it: holding a record back is easy and opening it
// up is not. An assistant may restrict or label; only a person who can already
// open the record, and who manages the workspace, may undo either.
import { sql, type Kysely } from "kysely";
import { isAPersonsOwnAnswer, NEEDS_A_PERSON } from "@cobblr/platform-contract/person-door";
import { platform } from "@cobblr/platform-contract";
import type { AudienceChoice } from "@cobblr/platform-contract/record-access";
import { byName } from "@cobblr/platform-contract/name-order";
import { ADMIN_TIER, roleSatisfies } from "@cobblr/platform-contract/org-roles";
import type { RecordAccessDB } from "./db.js";

export class AccessRefusal extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export interface Who {
  orgId: string;
  userId: string;
  role: string;
  db: Kysely<RecordAccessDB>;
}
export interface Ref {
  kind: string;
  id: string;
}

export const mayManage = (role: string) => roleSatisfies(role, ADMIN_TIER);

function requireManager(who: Who, what: string): void {
  if (!mayManage(who.role)) throw new AccessRefusal(403, "forbidden", `Only an owner, an admin or an editor of this workspace can ${what}.`);
}

/** The record as this person sees it, or a refusal that says no more than that
 *  it is not here: "you may not see it" would be telling. */
async function theRecord(who: Who, ref: Ref): Promise<{ kind: string; id: string; title: string; instance?: string; tablePrefix?: string }> {
  if (ref.kind === "platform:instance") {
    const list = await platform().recordAccess.listSubject(who.orgId, ref.id);
    if (!list) throw new AccessRefusal(404, "not_found", "That list is not here.");
    return { ...list, kind: ref.kind };
  }
  const kind = await platform().entities.baseKindOf(who.orgId, ref.kind).catch(() => ref.kind);
  const found = await platform().entities.lookup(who.orgId, kind, ref.id, { userId: who.userId, role: who.role });
  if (!found) throw new AccessRefusal(404, "not_found", "That record is not here.");
  return { kind, id: ref.id, title: found.title };
}

/** Names or principals, as principals. A name that is nobody's is said back:
 *  a rule that silently dropped one would keep out the person it was for. */
export async function readAudience(orgId: string, said: readonly string[]): Promise<{ audience: string[]; choices: AudienceChoice[] }> {
  const choices = await platform().recordAccess.audienceChoices(orgId);
  const audience: string[] = [];
  for (const raw of said.map((s) => s.trim()).filter(Boolean)) {
    const plain = raw.toLowerCase();
    const hits = choices.filter((c) => c.principal === raw || c.label.toLowerCase() === plain || (c.group === "role" && c.principal === `r:${plain.replace(/s$/, "")}`));
    if (hits.length === 0) throw new AccessRefusal(400, "unknown_audience", `There is no role or person here called "${raw}".`);
    if (hits.length > 1) throw new AccessRefusal(400, "ambiguous_audience", `"${raw}" could be ${hits.map((h) => `${h.label} (${h.group === "person" ? "a person" : "a role"})`).join(" or ")}. Pick one from the list.`);
    if (!audience.includes(hits[0]!.principal)) audience.push(hits[0]!.principal);
  }
  return { audience, choices };
}

const inWords = (audience: readonly string[], choices: readonly AudienceChoice[]) =>
  audience.map((p) => choices.find((c) => c.principal === p)?.label ?? "someone who has left");

type AccessEvent = "sensitivity_label_created" | "sensitivity_label_changed" | "record_restricted" | "record_opened_up" | "record_labelled" | "record_unlabelled" | "sensitivity_label_deleted";

/** The change and its History line, both or neither: a restriction nobody can
 *  trace, or a line about one that never happened, is what an audit finds. */
function withHistory<T>(who: Who, work: (db: Kysely<RecordAccessDB>, say: (action: AccessEvent, about: Ref & { title: string }, diff?: Record<string, unknown>) => Promise<void>) => Promise<T>): Promise<T> {
  return platform().activity.transaction(who.orgId, who.db, (trx, log) =>
    work(trx, (action, about, diff = {}) => {
      const [module, entityType] = about.kind.split(":") as [string, string];
      return log({ orgId: who.orgId, userId: who.userId, action, ref: { module, entityType, entityId: about.id }, diff: { name: about.title, ...diff } });
    }),
  );
}
const LABEL = "core-record-access:label";

async function requirePerson(): Promise<void> {
  if (!(await isAPersonsOwnAnswer({}))) throw new AccessRefusal(403, "needs_a_person", NEEDS_A_PERSON);
}

export async function accessOf(who: Who, ref: Ref) {
  const record = await theRecord(who, ref);
  const [rule, labels, marks, choices] = await Promise.all([
    who.db.selectFrom("core_record_access_rules").selectAll().where("record_id", "=", record.id).executeTakeFirst(),
    who.db.selectFrom("core_record_access_labels").selectAll().orderBy("position").orderBy(byName("name")).orderBy("id").execute(),
    who.db.selectFrom("core_record_access_marks").select("label_id").where("record_id", "=", record.id).execute(),
    platform().recordAccess.audienceChoices(who.orgId),
  ]);
  const on = new Set(marks.map((m) => m.label_id));
  return {
    kind: record.kind,
    id: record.id,
    restricted: rule ? { audience: rule.audience, audience_names: inWords(rule.audience, choices), note: rule.note, set_at: rule.set_at } : null,
    labels: labels.filter((l) => on.has(l.id)).map((l) => ({ ...l, audience_names: l.audience ? inWords(l.audience, choices) : null })),
    available_labels: (record.instance ? [] : labels).filter((l) => !on.has(l.id)).map((l) => ({ id: l.id, name: l.name, color: l.color })),
    can_manage: mayManage(who.role),
  };
}

export async function restrict(who: Who, ref: Ref, said: readonly string[], note?: string | null) {
  requireManager(who, "restrict a record");
  const record = await theRecord(who, ref);
  const { audience, choices } = await readAudience(who.orgId, said);
  if (!audience.length) throw new AccessRefusal(400, "no_audience", "Say who may open it: at least one role or person.");
  if (!(await platform().recordAccess.isAmong(who.orgId, who.userId, audience))) {
    throw new AccessRefusal(409, "locks_you_out", "You would not be able to open this record yourself. Add yourself or your role, or ask someone who is on the list to restrict it.");
  }
  await platform().recordAccess.turnOn(who.orgId, { lists: !!record.instance });
  const row = { record_id: record.id, record_kind: record.kind, subject_instance: record.instance ?? null, subject_table_prefix: record.tablePrefix ?? null, audience, note: note?.trim() || null, set_by: who.userId, set_at: new Date() };
  await withHistory(who, async (db, say) => {
    await sql`select pg_advisory_xact_lock(hashtext('record-access-rule'), hashtext(${record.id}))`.execute(db);
    const before = await db.selectFrom("core_record_access_rules").select("audience").where("record_id", "=", record.id).forUpdate().executeTakeFirst();
    const person = await isAPersonsOwnAnswer({});
    if (before && audience.some((principal) => !before.audience.includes(principal)) && !person) {
      throw new AccessRefusal(403, "needs_a_person", NEEDS_A_PERSON);
    }
    await say("record_restricted", record, { audience: inWords(audience, choices) });
    const saved = await db
      .insertInto("core_record_access_rules")
      .values(row)
      .onConflict((oc) => oc.column("record_id").doUpdateSet({ audience, note: row.note, set_by: who.userId, set_at: row.set_at })
        .where(sql<boolean>`(${person} or core_record_access_rules.audience @> ${audience}::text[])`))
      .returning("record_id")
      .executeTakeFirst();
    if (!saved) throw new AccessRefusal(403, "needs_a_person", NEEDS_A_PERSON);
  });
  if (record.instance) await platform().recordAccess.changed(who.orgId);
  // event-loss-ok: Access checks read the saved restrictions at every door; this classification notice is optional.
  void platform().events.emit("core-record-access.record.restricted", { orgId: who.orgId, kind: record.kind, recordId: record.id });
  return { audience, audience_names: inWords(audience, choices) };
}

export async function openUp(who: Who, ref: Ref) {
  await requirePerson();
  requireManager(who, "open a restricted record to everyone");
  const record = await theRecord(who, ref);
  await withHistory(who, async (db, say) => {
    await sql`select pg_advisory_xact_lock(hashtext('record-access-rule'), hashtext(${record.id}))`.execute(db);
    await db.deleteFrom("core_record_access_rules").where("record_id", "=", record.id).execute();
    await say("record_opened_up", record);
  });
  if (record.instance) await platform().recordAccess.changed(who.orgId);
}

export async function label(who: Who, ref: Ref, said: string, opts: { evenIfHidden?: boolean } = {}) {
  if (!roleSatisfies(who.role, ["member"])) throw new AccessRefusal(403, "forbidden", "Only people who belong to this workspace can label a record.");
  const record = await theRecord(who, ref);
  if (record.instance) throw new AccessRefusal(400, "record_only", "Put sensitivity labels on records, not lists.");
  const labels = await who.db.selectFrom("core_record_access_labels").selectAll().execute();
  const l = labels.find((x) => x.id === said || x.name.toLowerCase() === said.trim().toLowerCase());
  if (!l) throw new AccessRefusal(400, "unknown_label", labels.length ? `There is no label called "${said}" here. The labels are ${labels.map((x) => x.name).join(", ")}.` : "This workspace has no sensitivity labels yet. An owner or admin adds them in Configuration, Record access.");
  const loses = !!l.audience && !(await platform().recordAccess.isAmong(who.orgId, who.userId, l.audience));
  if (loses && !opts.evenIfHidden) {
    throw new AccessRefusal(409, "you_would_lose_it", `${l.name} is kept to people you are not among, so this record will disappear for you the moment you label it. Label it anyway?`);
  }
  await platform().recordAccess.turnOn(who.orgId);
  await withHistory(who, async (db, say) => {
    // The line first: after the label this person may not be able to name the record.
    await say("record_labelled", record, { label: l.name });
    await db
      .insertInto("core_record_access_marks")
      .values({ record_id: record.id, record_kind: record.kind, label_id: l.id, marked_by: who.userId })
      .onConflict((oc) => oc.columns(["record_id", "label_id"]).doNothing())
      .execute();
  });
  // event-loss-ok: Access checks read the saved restrictions at every door; this classification notice is optional.
  void platform().events.emit("core-record-access.record.labelled", { orgId: who.orgId, kind: record.kind, recordId: record.id, label: l.name });
  return { label: l.name, hidden_from_you: loses };
}

export async function unlabel(who: Who, ref: Ref, labelId: string) {
  await requirePerson();
  requireManager(who, "take a sensitivity label off");
  const record = await theRecord(who, ref);
  await withHistory(who, async (db, say) => {
    const gone = await db.deleteFrom("core_record_access_marks").where("record_id", "=", record.id).where("label_id", "=", labelId).returning("label_id").executeTakeFirst();
    if (!gone) throw new AccessRefusal(404, "not_found", "That label is not on this record.");
    const l = await db.selectFrom("core_record_access_labels").select("name").where("id", "=", labelId).executeTakeFirst();
    await say("record_unlabelled", record, { label: l?.name ?? "" });
  });
}

export interface LabelInput {
  name: string;
  banner: string;
  handling?: string | null;
  color?: string;
  audience?: string[] | null;
  allow_public?: boolean;
  allow_ai?: boolean;
}

/** Only someone inside a label may change it, or an admin outside it could
 *  let themselves in. */
async function requireInside(who: Who, audience: string[] | null): Promise<void> {
  if (audience && !(await platform().recordAccess.isAmong(who.orgId, who.userId, audience))) {
    throw new AccessRefusal(403, "outside_label", "This label is kept to people you are not among, so you cannot change it. Someone it names, or the owner, can.");
  }
}

export async function saveLabel(who: Who, id: string | null, input: LabelInput) {
  await requirePerson();
  requireManager(who, "define sensitivity labels");
  const audience = input.audience ? (await readAudience(who.orgId, input.audience)).audience : null;
  if (audience && !audience.length) throw new AccessRefusal(400, "no_audience", "Name at least one role or person, or choose everyone in the workspace.");
  await requireInside(who, audience);
  const taken = await who.db.selectFrom("core_record_access_labels").select("id").where((eb) => eb(eb.fn("lower", ["name"]), "=", input.name.trim().toLowerCase())).executeTakeFirst();
  if (taken && taken.id !== id) throw new AccessRefusal(409, "name_taken", `There is already a label called ${input.name.trim()}.`);
  const values = {
    name: input.name.trim(),
    banner: input.banner.trim(),
    handling: input.handling?.trim() || null,
    ...(input.color ? { color: input.color } : {}),
    audience,
    allow_public: input.allow_public ?? false,
    allow_ai: input.allow_ai ?? false,
    updated_at: new Date(),
  };
  return withHistory(who, async (db, say) => {
    const before = id ? await db.selectFrom("core_record_access_labels").selectAll().where("id", "=", id).forUpdate().executeTakeFirst() : null;
    if (id && !before) throw new AccessRefusal(404, "not_found", "That label is gone.");
    if (before) await requireInside(who, before.audience);
    const row = id
      ? await db.updateTable("core_record_access_labels").set(values).where("id", "=", id).returningAll().executeTakeFirstOrThrow()
      : await db.insertInto("core_record_access_labels").values({ ...values, created_by: who.userId }).onConflict((oc) => oc.doNothing()).returningAll().executeTakeFirst();
    if (!row) throw new AccessRefusal(409, "name_taken", `There is already a label called ${input.name.trim()}.`);
    await say(id ? "sensitivity_label_changed" : "sensitivity_label_created", { kind: LABEL, id: row.id, title: row.name });
    return row;
  });
}

export async function deleteLabel(who: Who, id: string) {
  await requirePerson();
  requireManager(who, "delete a sensitivity label");
  await withHistory(who, async (db, say) => {
    const row = await db.selectFrom("core_record_access_labels").selectAll().where("id", "=", id).forUpdate().executeTakeFirst();
    if (!row) throw new AccessRefusal(404, "not_found", "That label is gone.");
    await requireInside(who, row.audience);
    const used = await db.selectFrom("core_record_access_marks").select((eb) => eb.fn.countAll<string>().as("n")).where("label_id", "=", id).executeTakeFirst();
    const n = Number(used?.n ?? 0);
    // Deleting it would open every record it holds back in one press.
    if (n > 0) throw new AccessRefusal(409, "label_in_use", n === 1 ? `${row.name} is on 1 record. Take it off that one first.` : `${row.name} is on ${n} records. Take it off those first.`);
    await db.deleteFrom("core_record_access_labels").where("id", "=", id).execute();
    await say("sensitivity_label_deleted", { kind: LABEL, id, title: row.name });
  });
}
