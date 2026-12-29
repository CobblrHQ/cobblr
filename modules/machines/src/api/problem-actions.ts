// The actions behind a machine's problem (machines:report-problem, machines:clear-problem,
// machines:restore-problem, machines:note-started-despite-problem): the same service the routes call.
import { platform, requireActionEntity } from "@cobblr/platform-contract";
import type { Kysely } from "kysely";
import type { MachinesDB } from "../db.js";
import { noteStartedDespite, putBack, report, restore, type Outcome } from "./problems.js";

const said = (v: unknown): string => (typeof v === "string" ? v : "");

function answer(out: Outcome) {
  return out.ok ? { ok: true as const, summary: out.summary, data: { problem: out.problem } } : { ok: false as const, error: out.message, code: out.code };
}

export function registerProblemActions(): void {
  const dbOf = async (orgId: string) => (await platform().tenants.getDb(orgId)) as Kysely<MachinesDB>;
  platform().actions.registerHandler("machines.report-problem", async (ctx) => {
    const machine = requireActionEntity(ctx);
    return answer(await report(await dbOf(ctx.orgId), { orgId: ctx.orgId, userId: ctx.userId ?? null }, machine.id, said(ctx.args?.words)));
  });
  platform().actions.registerHandler("machines.clear-problem", async (ctx) => {
    const machine = requireActionEntity(ctx);
    return answer(await putBack(await dbOf(ctx.orgId), { orgId: ctx.orgId, userId: ctx.userId ?? null }, machine.id, said(ctx.args?.what_was_done), ctx.args?.problem_id));
  });
  platform().actions.registerHandler("machines.restore-problem", async (ctx) => {
    const machine = requireActionEntity(ctx);
    return answer(await restore(await dbOf(ctx.orgId), { orgId: ctx.orgId, userId: ctx.userId ?? null }, machine.id, ctx.args?.problem_id));
  });
  platform().actions.registerHandler("machines.note-started-despite-problem", async (ctx) => {
    const machine = requireActionEntity(ctx);
    const noted = await noteStartedDespite(await dbOf(ctx.orgId), { orgId: ctx.orgId, userId: ctx.userId ?? null }, machine.id, said(ctx.args?.what) || "started work");
    return { ok: true, summary: noted ? "Noted on the problem who started work despite it." : "No problem was open." };
  });
  const undoProblem = (action_id: string, args: Record<string, unknown>) => (result: unknown) => {
    const r = result as { ok?: boolean; data?: { problem?: { id: string } } } | null;
    return r?.ok && r.data?.problem ? { action_id, args: { ...args, problem_id: r.data.problem.id } } : null;
  };
  // UNDO: takes back the problem this run reported, by its id; a newer problem is left alone
  platform().actions.registerUndo("machines.report-problem", undoProblem("machines:clear-problem", { what_was_done: "The report was taken back" }));
  // UNDO: reopens the problem this run cleared, by its id, within 15 minutes
  platform().actions.registerUndo("machines.clear-problem", undoProblem("machines:restore-problem", {}));
  // UNDO: clears the problem this run reopened, by its id
  platform().actions.registerUndo("machines.restore-problem", undoProblem("machines:clear-problem", { what_was_done: "Put back in use" }));
}
