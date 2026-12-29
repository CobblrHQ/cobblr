// The handlers behind the item revision and change order actions. Wired in ./index.ts.
import { ActionRefusal, countOf, platform, requireActionEntity, type ActionInvokeContext } from "@cobblr/platform-contract";
import { dayLabel } from "@cobblr/platform-contract/day";
import { componentsNamed } from "../component-search.js";
import type { Change, ChangeStatus } from "../db.js";
import { acceptChange, addToChange, announceReleased, approveChange, changeName, declineChange, jobsSentence, moveJobs, openJobs, removeFromChange, requestChange, returnChange, startRevisions, submitChange } from "../changes.js";
import { releaseDue } from "../release-changes.js";
import { revisionOf, type Db } from "../revisions.js";
import { findPlan } from "./build-steps.js";

export const REVIEW_ASKED = "builds.change-review-asked";

const text = (v: unknown, max: number): string | null => (typeof v === "string" && v.trim() ? v.trim().slice(0, max) : null);
const dbFor = async (orgId: string) => (await platform().tenants.getDb(orgId)) as Db;

async function on(ctx: ActionInvokeContext) {
  const e = requireActionEntity(ctx);
  const db = await dbFor(ctx.orgId);
  await releaseDue(db, ctx.orgId);
  return { db, id: e.id, who: { orgId: ctx.orgId, userId: ctx.userId } };
}

/** A part somebody named: its id, or its name in whichever collection holds it. */
async function partOf(orgId: string, said: unknown): Promise<string> {
  const want = text(said, 300);
  if (!want) throw new ActionRefusal("Say which part.");
  if (/^[0-9a-f-]{36}$/i.test(want)) return want;
  const hits = await componentsNamed(orgId, want);
  if (hits.length === 1) return hits[0]!.id;
  throw new ActionRefusal(hits.length ? `More than one part is called ${want}. Say which by its id.` : `No part is called ${want}.`);
}

async function approverFrom(orgId: string, said: unknown): Promise<{ person: string; user: string; name: string } | null> {
  const want = text(said, 200);
  if (!want) return null;
  const fill = await platform().actions.argChoices(orgId, "builds:change", [{ who: { choicesFrom: "people" } }]);
  const people = (fill({ who: { choicesFrom: "people" } }) as { who: { choices?: Array<{ value: string; label: string }> } }).who.choices ?? [];
  const p = people.find((x) => x.value === want) ?? people.find((x) => x.label.toLowerCase() === want.toLowerCase());
  if (!p) throw new ActionRefusal(`Nobody called ${want} is on the People list.`);
  const user = await platform().accounts.userForPerson(orgId, p.value);
  if (!user) throw new ActionRefusal(`${p.label} has no sign-in here, so they could not approve it.`);
  return { person: p.value, user, name: p.label };
}

async function askForReview(orgId: string, from: string | null, c: Change, asked: string | null): Promise<void> {
  const to = asked ? [asked] : (await platform().notifications.audienceFor(orgId, REVIEW_ASKED)).filter((u) => u !== from);
  const link_url = await platform().entities.recordAddressForEntity(orgId, "builds:change", c.id).catch(() => undefined);
  for (const userId of new Set(to))
    await platform()
      // dispatch-per-row-ok: one message to each person who may approve, about this one change.
      .notifications.dispatch({ orgId, userId, eventType: REVIEW_ASKED, message: `${changeName(c)} is waiting for approval.`, module: "builds", entityType: "change", entityId: c.id, ...(link_url ? { link_url } : { no_link_reason: "the change was removed since" }) })
      .catch((err: unknown) => console.error("[builds] notice not sent:", (err as Error).message));
}

export function registerChangeActions(): void {
  const handle = platform().actions.registerHandler.bind(platform().actions);

  handle("builds.start-revisions", async (ctx) => {
    const { db, id, who } = await on(ctx);
    const r = await startRevisions(db, who, id, { rev: text(ctx.args?.rev, 20), effective: ctx.args?.effective_date });
    return { ok: true, summary: `${r.part_name} is under revision control at revision ${r.rev}. Its recipe changes through a change order from now on.`, data: { revision: r.id, rev: r.rev } };
  });

  handle("builds.request-change", async (ctx) => {
    const { db, id, who } = await on(ctx);
    const title = text(ctx.args?.title, 200);
    if (!title) throw new ActionRefusal("Say what should change.");
    const c = await requestChange(db, who, id, { title, reason: text(ctx.args?.reason, 5_000) });
    // event-loss-ok: The recipe, schedule and counts are stored and execution reads them directly; this optional planning notice does not move stock or record time.
    void platform().events.emit("builds.change.requested", { orgId: ctx.orgId, changeId: c.id, change: changeName(c), title: c.title });
    return { ok: true, summary: `${changeName(c)}, is asked for. Nothing changes until it is approved.`, data: { change: c.id, number: c.number } };
  });

  handle("builds.accept-change", async (ctx) => {
    const { db, id, who } = await on(ctx);
    const { change, drafted } = await acceptChange(db, who, id);
    return { ok: true, summary: `${changeName(change)}, is being worked on. ${drafted.map((r) => `Revision ${r.rev} of ${r.part_name}`).join(", ")} ${drafted.length === 1 ? "is" : "are"} ready to edit.`, data: { change: change.id, revisions: drafted.map((r) => ({ id: r.id, rev: r.rev, part_id: r.part_id })) } };
  });

  handle("builds.add-to-change", async (ctx) => {
    const { db, id, who } = await on(ctx);
    const out = await addToChange(db, who, id, await partOf(ctx.orgId, ctx.args?.part));
    return { ok: true, summary: `${out.part} is in ${changeName(out.change)}${out.drafted ? `, at revision ${out.drafted.rev}` : ""}.`, data: { change: out.change.id, revision: out.drafted?.id ?? null } };
  });

  handle("builds.remove-from-change", async (ctx) => {
    const { db, id, who } = await on(ctx);
    const out = await removeFromChange(db, who, id, await partOf(ctx.orgId, ctx.args?.part));
    return { ok: true, summary: `${out.part} is no longer in ${changeName(out.change)}.`, data: { change: out.change.id } };
  });

  handle("builds.submit-change", async (ctx) => {
    const { db, id, who } = await on(ctx);
    const approver = await approverFrom(ctx.orgId, ctx.args?.approver);
    const c = await submitChange(db, who, id, approver?.person ?? null);
    await askForReview(ctx.orgId, ctx.userId, c, approver?.user ?? null);
    return { ok: true, summary: `${changeName(c)}, is waiting for approval${approver ? ` by ${approver.name}` : ""}.`, data: { change: c.id } };
  });

  handle("builds.return-change", async (ctx) => {
    const { db, id, who } = await on(ctx);
    const c = await returnChange(db, who, id, text(ctx.args?.note, 2_000));
    return { ok: true, summary: `${changeName(c)}, is being worked on again.`, data: { change: c.id } };
  });

  handle("builds.decline-change", async (ctx) => {
    const { db, id, who } = await on(ctx);
    const c = await declineChange(db, who, id, text(ctx.args?.note, 2_000));
    return { ok: true, summary: `${changeName(c)}, is declined. Nothing about the parts changed.`, data: { change: c.id } };
  });

  handle("builds.approve-change", async (ctx) => {
    const { db, id, who } = await on(ctx);
    const jobs = text(ctx.args?.open_jobs, 10);
    if (jobs && jobs !== "finish" && jobs !== "move") throw new ActionRefusal("Open jobs either finish on the old revision or move to the new one.");
    const out = await approveChange(db, who, id, { effective: ctx.args?.effective_date, note: text(ctx.args?.note, 2_000), ...(jobs ? { openJobs: jobs as "finish" | "move" } : {}) });
    if (!out.released) return { ok: true, summary: `${changeName(out.change)}, is approved and takes effect on ${dayLabel(out.change.effective_date)}.`, data: { change: out.change.id, status: "approved" } };
    await announceReleased(ctx.orgId, out.released);
    const now = out.released.revisions.map((r) => `${r.to.part_name} is at revision ${r.to.rev}`).join(", ");
    return { ok: true, summary: `${now}. ${jobsSentence(out.released)}`.trim(), data: { change: out.change.id, status: "released", revisions: out.released.revisions.map((r) => ({ id: r.to.id, part_id: r.to.part_id, rev: r.to.rev, jobs_moved: r.moved, jobs_staying: r.staying })) } };
  });

  // A job planned before the change, moved by whoever knows nothing was made yet.
  handle("builds.use-released-revision", async (ctx) => {
    const { db, id } = await on(ctx);
    const plan = await findPlan(db, id, ctx.args?.plan);
    if ("error" in plan) throw new ActionRefusal(plan.error!);
    const r = await revisionOf(db, id);
    if (r?.status !== "obsolete") throw new ActionRefusal(r ? `It is already planned to revision ${r.rev}.` : "This part is not under revision control.");
    const job = (await openJobs(db, r.id)).find((j) => j.id === plan.id);
    if (!job) throw new ActionRefusal("That job is not open.");
    if (job.started) throw new ActionRefusal(`Work was already logged on revision ${r.rev}, so this job finishes on it. Plan a new one for the rest.`);
    if (!(await db.transaction().execute((trx) => moveJobs(trx, [job])))) throw new ActionRefusal(`${r.part_name} has no released recipe to move it to.`);
    const now = await db.selectFrom("builds_planned").select(["build_id", "item_rev"]).where("id", "=", plan.id).executeTakeFirstOrThrow();
    // event-loss-ok: The recipe, schedule and counts are stored and execution reads them directly; this optional planning notice does not move stock or record time.
    void platform().events.emit("builds.planned.moved", { orgId: ctx.orgId, plannedId: plan.id, buildId: now.build_id, rev: now.item_rev, from: r.rev });
    return { ok: true, summary: `${countOf(Number(plan.qty), r.part_name)} will be made to revision ${now.item_rev}.`, data: { plan: plan.id, build: now.build_id, rev: now.item_rev } };
  });

  const check = (action: string, say: (s: ChangeStatus) => string | null) =>
    platform().actions.registerRecordCheck(`builds:${action}`, async ({ orgId, entity }) => {
      const c = await (await dbFor(orgId)).selectFrom("builds_changes").select("status").where("id", "=", entity.id).executeTakeFirst();
      return c ? say(c.status) : null; // the run says it is gone
    });
  const early = (s: ChangeStatus) => (s === "requested" || s === "in_work" ? null : "It is past the point where its parts change.");
  check("accept-change", (s) => (s === "requested" || s === "declined" ? null : "It was already taken on."));
  check("add-to-change", early);
  check("remove-from-change", early);
  check("submit-change", (s) => (s === "in_work" ? null : s === "requested" ? "Nobody has taken it on yet." : "It is not being worked on."));
  check("return-change", (s) => (s === "in_review" || s === "approved" ? null : "It is not waiting for approval."));
  check("approve-change", (s) => (s === "in_review" ? null : s === "approved" ? "It is approved and waiting for its day." : "It is not waiting for approval."));
  check("decline-change", (s) => (s === "released" ? "It is released." : s === "declined" ? "It was already declined." : null));
  platform().actions.registerRecordCheck("builds:start-revisions", async ({ orgId, entity }) =>
    (await (await dbFor(orgId)).selectFrom("builds_item_revisions").select("id").where("part_id", "=", entity.id).executeTakeFirst()) ? "It is already under revision control." : null,
  );
}
