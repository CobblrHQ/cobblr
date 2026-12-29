import { outboxTime, withOutboxTime } from "@cobblr/platform-contract/outbox-time";
import { costOfTime } from "./cost-rates.js";
import { sql, type Kysely } from "kysely";
import { platform } from "@cobblr/platform-contract";
import { narrowSweep } from "@cobblr/platform-contract/sweep-candidates";
import type { BuildsDB } from "./db.js";

export const JOB_COST_EVENT = "builds.job.cost_changed";

const rounded = (n: number): number => Math.max(0, Math.round(n * 10_000) / 10_000);

export async function jobCostState(db: Kysely<BuildsDB>, orgId: string, jobId: string, rev: number) {
  const job = await db.selectFrom("builds_planned").selectAll().select(sql<string>`to_char(cost_on, 'YYYY-MM-DD')`.as("cost_on")).where("id", "=", jobId).executeTakeFirst();
  const build = await db.selectFrom("builds_builds").select(["name", "output_part_id"]).where("id", "=", job?.build_id ?? jobId).executeTakeFirst();
  if (!build) return null;
  let q = db.selectFrom("builds_runs").select(["consumed", "built_at"]).orderBy("built_at");
  q = job ? q.where("planned_id", "=", job.id) : q.where("build_id", "=", jobId).where("planned_id", "is", null);
  const runs = await q.execute();
  let material = 0;
  for (const r of runs) {
    if (!Array.isArray(r.consumed)) continue;
    for (const c of r.consumed as Array<{ quantity?: unknown; unit_cost?: unknown }>) material += (Number(c.quantity) || 0) * (Number(c.unit_cost) || 0);
  }
  let labour = 0, burden = 0, scrapped = 0, scrapQty = 0;
  const notCosted: string[] = [];
  if (job) {
    const ops = await db.selectFrom("builds_operations").select(["id", "name", "work_centre", "cost_rate"]).where("planned_id", "=", job.id).execute();
    const times = await db.selectFrom("builds_op_time").select(["operation_id", "kind", "minutes"]).where("planned_id", "=", job.id).execute();
    const counts = await db.selectFrom("builds_op_qty").select(["operation_id", "kind", "quantity"]).where("planned_id", "=", job.id).where("voided_at", "is", null).execute();
    for (const op of ops) {
      const rate = op.cost_rate;
      const mine = times.filter((t) => t.operation_id === op.id);
      const minutes = (kind: string) => mine.filter((t) => t.kind === kind).reduce((n, t) => n + Number(t.minutes), 0);
      const setup = minutes("setup"), labor = minutes("labor"), machine = minutes("machine");
      const good = counts.filter((c) => c.operation_id === op.id && c.kind === "good").reduce((n, c) => n + Number(c.quantity), 0);
      const scrap = counts.filter((c) => c.operation_id === op.id && c.kind === "scrap").reduce((n, c) => n + Number(c.quantity), 0);
      scrapQty += scrap;
      if (!rate) { notCosted.push(op.work_centre || op.name); continue; }
      const { labour: l, burden: b } = costOfTime(rate, { setup, labor, machine });
      labour += l; burden += b;
      scrapped += good + scrap > 0 ? (l + b) * scrap / (good + scrap) : 0;
    }
    scrapped += (Math.max(0, material) + Number(job.outside_cost)) * Math.min(1, scrapQty / Number(job.qty));
  }
  // The books take each change on the day it happened, never back on the day the job was released.
  const noted = job ? await db.selectFrom("builds_job_events").select("at").where("planned_id", "=", job.id).orderBy("at", "desc").limit(1).executeTakeFirst() : undefined;
  const moments = [runs.at(-1)?.built_at, noted?.at].flatMap((d) => (d ? [new Date(d).getTime()] : []));
  const changed = moments.length ? new Date(Math.max(...moments)) : null;
  return {
    orgId, jobId, jobNumber: job?.job_no ?? build.name, customer: job?.customer ?? null, rev,
    status: job ? (job.status === "cancelled" ? "cancelled" as const : job.status === "done" ? "closed" as const : "open" as const) : "closed" as const,
    becomes: build.output_part_id ? "stock" as const : "cost_of_sales" as const,
    on: await platform().accounts.dayFor(null, changed ? { now: changed } : {}),
    not_costed: [...new Set(notCosted)],
    costs: { material: rounded(material), labour: notCosted.length ? null : rounded(labour), burden: notCosted.length ? null : rounded(burden), outside: Number(job?.outside_cost ?? 0), scrapped: rounded(notCosted.length ? (Math.max(0, material) + Number(job?.outside_cost ?? 0)) * Math.min(1, scrapQty / Number(job?.qty ?? 1)) : scrapped) },
  };
}

/** Send what is marked: one build just run, or every one whose retry is due. */
export async function tellJobCosts(db: Kysely<BuildsDB>, orgId: string, buildId?: string): Promise<void> {
  try {
    let q = db.selectFrom("builds_cost_outbox").select("build_id").where((e) => e("told_seq", "<", e.ref("seq"))).orderBy("next_attempt_at").limit(50);
    q = buildId ? q.where("build_id", "=", buildId) : q.where("next_attempt_at", "<=", new Date());
    for (const { build_id } of await q.execute()) {
      // SKIP-IF-BUSY OK: another sender has this build; a run it did not read leaves it marked, and the sweep sends it.
      await platform().exclusive.run(`builds:cost:${orgId}:${build_id}`, async () => {
        let row = await db.selectFrom("builds_cost_outbox").selectAll().where("build_id", "=", build_id).where((e) => e("told_seq", "<", e.ref("seq"))).executeTakeFirst();
        if (!row) return;
        const mine = () => db.updateTable("builds_cost_outbox").where("build_id", "=", build_id).where("seq", "=", row!.seq);
        try {
          const floor = await db.selectFrom("builds_planned").select("id").where("id", "=", build_id).executeTakeFirst();
          const snapshot = floor ? await db.transaction().setIsolationLevel("repeatable read").execute(async (trx) => {
            const current = await trx.selectFrom("builds_cost_outbox").selectAll().where("build_id", "=", build_id).where((e) => e("told_seq", "<", e.ref("seq"))).executeTakeFirst();
            return current ? { row: current, state: await jobCostState(trx, orgId, build_id, Number(current.seq)) } : null;
          }) : { row, state: await jobCostState(db, orgId, build_id, Number(row.seq)) };
          if (!snapshot) return;
          row = snapshot.row;
          const state = snapshot.state;
          const occurredAt = outboxTime(row);
          const completed = withOutboxTime(row.completed, occurredAt);
          await mine().set({ completed: sql`${JSON.stringify(completed)}::jsonb` }).execute();
          if (state) await platform().events.emit(JOB_COST_EVENT, state, {
            id: `${build_id}:${row.seq}`, completed, occurredAt, required: [],
            acknowledge: async (key) => {
              completed.push(key);
              await mine().set({ completed: sql`${JSON.stringify(completed)}::jsonb` }).execute();
            },
            refused: async () => {},
          });
          await mine().set({ told_seq: row.seq, last_error: null }).execute();
        // pass-catch: the failure is kept on the build's row, which the sweep sends again.
        } catch (err) {
          await mine().set({ last_error: (err as Error).message.slice(0, 1000), attempts: sql`attempts + 1`, next_attempt_at: sql`now() + least(interval '1 minute' * power(2, least(attempts, 9)), interval '6 hours')` }).execute();
        }
      });
    }
  // pass-catch: the run is recorded; telling the books must not fail it, and the sweep sends the mark.
  } catch (err) {
    console.warn(`[builds] a build's cost could not be told yet: ${(err as Error).message}`);
  }
}

export async function hasJobCostsToTell({ db }: { db: unknown }): Promise<boolean> {
  return !!(await (db as Kysely<BuildsDB>).selectFrom("builds_cost_outbox").select("build_id").where((e) => e("told_seq", "<", e.ref("seq"))).limit(1).executeTakeFirst());
}

export function registerJobCostSweep(): void {
  // SAYS-WHY: only tells the books what already happened here; no record of this module changes.
  platform().sweeps.register(narrowSweep({
    name: "builds.job-cost", module: "builds", everyMs: 60_000,
    visit: async ({ orgId, db }) => { await tellJobCosts(db as Kysely<BuildsDB>, orgId); },
  }, hasJobCostsToTell));
}
