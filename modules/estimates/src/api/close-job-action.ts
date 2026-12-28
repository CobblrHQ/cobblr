// Close this job (estimates:close-job): the handler its manifest entry names. Wired in ./index.ts.
import { platform, requireActionEntity, readJsonArg } from "@cobblr/platform-contract";
import { formatStoredMoney } from "@cobblr/platform-contract/money";
import { closeJob } from "../jobs.js";
import { CloseBody } from "../schema.js";
import { answered, parsed } from "./answered.js";

export function registerCloseJobAction(): void {
  platform().actions.registerHandler("estimates.close-job", answered((ctx) => requireActionEntity(ctx).id, async ({ db, who, id, args }) => {
    const job = await closeJob(db, who, id, parsed(CloseBody.safeParse({ materials: readJsonArg(args, "materials") ?? [] })));
    const c = job.comparison!;
    const money = (n: number) => formatStoredMoney(n, "amount", { currency: job.currency });
    const compared = c.steps.some((s) => s.actual) || c.materials.some((m) => m.actual);
    return { summary: `${job.number} is closed.${compared ? ` What was logged cost ${money(c.compared.actual)} against ${money(c.compared.estimated)} estimated.` : ""}${c.not_logged.length ? ` Not logged: ${c.not_logged.join(", ")}.` : ""}`, data: { job_id: job.id } };
  }));
}
