// Customer accepted (estimates:accept-estimate): the handler its manifest entry names. Wired in ./index.ts.
import { platform, requireActionEntity } from "@cobblr/platform-contract";
import { acceptEstimate } from "../estimates.js";
import { type RoutingAnswer, createJob } from "../jobs.js";
import { AcceptBody } from "../schema.js";
import { answered, parsed } from "./answered.js";

const number = (v: unknown) => (v === undefined || v === null || v === "" ? undefined : Number(v));
const text = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
const routed = (r: RoutingAnswer) => (r.ok ? "" : ` Its routing is not in Builds yet: ${r.message}`);

export function registerAcceptEstimateAction(): void {
  platform().actions.registerHandler("estimates.accept-estimate", answered((ctx) => requireActionEntity(ctx).id, async ({ db, who, id, args }) => {
    const input = parsed(AcceptBody.safeParse({ quantity: number(args.quantity), customer_po: text(args.customer_po), due_date: text(args.due_date) }));
    await acceptEstimate(db, who, id, input);
    const made = await createJob(db, who, { estimate_id: id, due_date: input.due_date });
    return { summary: `Order confirmed. Job ${made.job.number} is made for ${Number(made.job.qty)}.${routed(made.routing)}`, data: { job_id: made.job.id, order_id: made.job.order_id } };
  }));
}
