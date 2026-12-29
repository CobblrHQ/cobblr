import { platform, requireActionEntity } from "@cobblr/platform-contract";
import { isRealDay } from "@cobblr/platform-contract/day";
import { optionalField } from "@cobblr/platform-contract/optional-fields";
import { z } from "zod";
import { costRates, saveCostRate, undoCostRate } from "../cost-rates.js";
import { mayReadCosts } from "../cost-visibility.js";
import { setJobOutsideCost } from "../jobs.js";
import { jobCostState } from "../job-cost.js";
import { amount, on, read, str } from "./floor-action.js";

export const RateBody = z.object({
  work_centre: z.string().trim().min(1).max(200),
  effective_on: z.string().refine(isRealDay, "Use a real date"),
  labour_rate: z.number().finite().nonnegative().max(1e9),
  machine_rate: z.number().finite().nonnegative().max(1e9),
  setup_rate: optionalField(z.number().finite().nonnegative().max(1e9)),
});

export function registerCostActions(): void {
  on("cost-rates", async (ctx, args, db) => {
    if (!await mayReadCosts(ctx.orgId, ctx.userId, ctx.wire?.hiddenFields)) return { ok: true, summary: "Costs are hidden from you.", data: { hidden: true } };
    const items = await costRates(db, str(args.work_centre) || null);
    return { ok: true, summary: "Dated rates in the workspace currency.", data: { items } };
  });
  on("set-cost-rate", async (ctx, args, db) => {
    if (!await mayReadCosts(ctx.orgId, ctx.userId, ctx.wire?.hiddenFields)) return { ok: false, error: "Costs are hidden from you, so their rates cannot be changed." };
    const input = read(RateBody, { ...args, labour_rate: amount(args.labour_rate), machine_rate: amount(args.machine_rate), setup_rate: amount(args.setup_rate) });
    const rate = await saveCostRate(db, { ...input, setup_rate: input.setup_rate ?? null });
    return { ok: true, summary: "Rate saved. Released jobs keep their rates.", data: rate };
  });
  on("undo-cost-rate", async (ctx, args, db) => {
    if (!ctx.userId || !await platform().auth.userMayRun({ orgId: ctx.orgId, userId: ctx.userId, actionId: "builds:set-cost-rate" })) return { ok: false, error: "You cannot change cost rates." };
    if (!await mayReadCosts(ctx.orgId, ctx.userId, ctx.wire?.hiddenFields)) return { ok: false, error: "Costs are hidden from you." };
    const { rate } = read(z.object({ rate: z.string().uuid() }), args);
    await undoCostRate(db, rate);
    return { ok: true, summary: "That rate was taken back." };
  });
  // UNDO: undoCostRate locks the centre and refuses if a later rate replaced this one or a released job uses it.
  platform().actions.registerUndo("builds.set-cost-rate", (result) => {
    const r = result as { ok?: boolean; data?: { id?: string; created?: boolean } } | null;
    return r?.ok && r.data?.id && r.data.created ? { action_id: "builds:undo-cost-rate", args: { rate: r.data.id } } : null;
  });
  on("set-job-outside-cost", async (ctx, args, db, who) => {
    if (!await mayReadCosts(ctx.orgId, ctx.userId, ctx.wire?.hiddenFields)) return { ok: false, error: "Costs are hidden from you." };
    const input = read(z.object({ cost: z.number().finite().nonnegative().max(1e9), expected: optionalField(z.number().finite().nonnegative().max(1e9)) }), { cost: amount(args.cost), expected: amount(args.expected) });
    const data = await setJobOutsideCost(db, ctx.orgId, who, requireActionEntity(ctx).id, input.cost, input.expected);
    return { ok: true, summary: "Outside work cost saved.", data };
  });
  platform().actions.registerUndo("builds.set-job-outside-cost", (result) => {
    const r = result as { ok?: boolean; data?: { job: string; cost: number; previous: number } } | null;
    return r?.ok && r.data ? { action_id: "builds:set-job-outside-cost", entity_kind: "builds:job", entity_id: r.data.job, args: { cost: r.data.previous, expected: r.data.cost } } : null;
  });
  on("job-cost", async (ctx, _args, db) => {
    if (!await mayReadCosts(ctx.orgId, ctx.userId, ctx.wire?.hiddenFields)) return { ok: true, summary: "Costs are hidden from you.", data: { hidden: true } };
    const { id } = read(z.object({ id: z.string().uuid() }), { id: requireActionEntity(ctx).id });
    const row = await db.selectFrom("builds_cost_outbox").select("seq").where("build_id", "=", id).executeTakeFirst();
    const state = await jobCostState(db, ctx.orgId, id, Number(row?.seq ?? 0));
    return state ? { ok: true, summary: state.not_costed.length ? `Not costed: ${state.not_costed.join(", ")}.` : "This job's cost in the workspace currency.", data: state } : { ok: false, error: "That job is not here." };
  });
}
