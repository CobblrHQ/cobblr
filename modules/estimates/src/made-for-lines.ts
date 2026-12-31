// An estimate's job names the order line it is for, which Builds cannot know.
// So this module answers how many of that line came out good, from what Builds
// counted on the job's run.

import type { Kysely } from "kysely";
import { platform } from "@cobblr/platform-contract";
import { registerLineCounter, type LineCount } from "@cobblr/platform-contract/line-counts";
import type { EstimatesDB } from "./db.js";
import { ask } from "./doors.js";
import { JOB_KIND } from "./jobs.js";

interface Run { id: string; qty: number; good: number }

export function registerMadeForLines(): void {
  registerLineCounter({
    module: "estimates",
    read: async (orgId, order, lines) => {
      const out = new Map<string, LineCount>();
      const db = (await platform().tenants.getDb(orgId)) as Kysely<EstimatesDB>;
      const jobs = await db.selectFrom("estimates_jobs").select(["id", "order_line_id", "planned_id"]).where("order_id", "=", order.id)
        .where("order_line_id", "in", lines.map((l) => l.id)).where("status", "!=", "cancelled").where("planned_id", "is not", null).execute();
      if (!jobs.length) return out;
      const who = { orgId, userId: null };
      const runs = async (kind: string, id: string): Promise<Run[]> => {
        const r = await ask(who, "builds:work-orders-for", { source_kind: kind, source_id: id });
        // Builds turned off since: nobody counts any more. Not answering is not the same thing.
        if (r.code === "module_not_enabled") return [];
        if (!r.ok || !Array.isArray(r.items)) throw new Error("What was made for this order could not be read. Try again.");
        return r.items as Run[];
      };
      const forOrder = await runs(order.kind, order.id);
      for (const j of jobs) {
        // A job tied to its order later still has its run under the job.
        const run = forOrder.find((r) => r.id === j.planned_id) ?? (await runs(JOB_KIND, j.id)).find((r) => r.id === j.planned_id);
        if (!run || !j.order_line_id || !(Number(run.qty) > 0)) continue;
        const had = out.get(j.order_line_id) ?? { planned: 0, made: 0 };
        out.set(j.order_line_id, { planned: had.planned + Number(run.qty), made: had.made + Number(run.good) });
      }
      return out;
    },
  });
}
