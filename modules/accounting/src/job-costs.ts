// What a job has cost, told by the module that runs it.
//
// The event carries the job's WHOLE cost so far, never one step of it, in the
// workspace's currency. The books work out where that cost belongs now (work in
// process while it is open, cost of goods sold or stock once it closes) and post
// the difference from what they hold. So a repeated, a late or a lost delivery
// all end the same way, and a job that is reopened comes back by itself.

import { keepAccountingEvent } from "./kept-events.js";
import { z } from "zod";
import { sql } from "kysely";
import { platform } from "@cobblr/platform-contract";
import { roundMoneyAmount } from "@cobblr/platform-contract/money";
import { isRealDay } from "@cobblr/platform-contract/day";
import type { AccountRole, Db, Trx } from "./db.js";
import type { ItemWho } from "./items.js";
import { accountOfRole, lockBooks, postEntry, type Log } from "./ledger.js";
import { accountingOn, openDay } from "./order-money.js";
import { change } from "./service.js";

export const JOB_COST_EVENT = "builds.job.cost_changed";

const amount = z.number().finite().min(0);
export const JobCost = z.object({
  orgId: z.string(),
  jobId: z.string().uuid(),
  jobNumber: z.string().nullish(),
  customer: z.string().nullish(),
  /** Goes up with every change to the job, so an older state that arrives late is left alone. */
  rev: z.number().int().min(0),
  status: z.enum(["open", "closed", "cancelled"]),
  /** Where a closed job's cost goes: sold with the job, or onto the shelf. */
  becomes: z.enum(["cost_of_sales", "stock"]).default("cost_of_sales"),
  /** The day this state is from, YYYY-MM-DD. */
  on: z.string().refine(isRealDay),
  not_costed: z.array(z.string()).default([]),
  costs: z.object({
    /** Stock the job took, at cost. Customer-owned material is worth 0 here: it is not the shop's. */
    material: amount.default(0),
    labour: amount.nullable().default(0),
    /** Machine and overhead at the work centre's rate. */
    burden: amount.nullable().default(0),
    outside: amount.default(0),
    /** The part of the four above that was scrapped. */
    scrapped: amount.default(0),
  }),
});
export type JobCost = z.infer<typeof JobCost>;

/** Where the job's cost belongs, as debits (+) and credits (-). It always adds up to nothing. */
export function placed(j: JobCost, currency: string): Partial<Record<AccountRole, number>> {
  const round = (v: number) => roundMoneyAmount(v, currency);
  const material = round(j.costs.material);
  const applied = round((j.costs.labour ?? 0) + (j.costs.burden ?? 0) + j.costs.outside);
  const all = round(material + applied);
  const scrap = j.status === "cancelled" ? all : Math.min(all, round(j.costs.scrapped));
  const good = round(all - scrap);
  const at: Partial<Record<AccountRole, number>> = { inventory_asset: -material, applied: -applied, scrap };
  const to: AccountRole = j.status !== "closed" ? "wip" : j.becomes === "stock" ? "inventory_asset" : "cogs";
  at[to] = round((at[to] ?? 0) + good);
  return at;
}

const ROLES = ["wip", "inventory_asset", "applied", "scrap", "cogs"] as const;

export async function takeJobCost(trx: Trx, log: Log, who: ItemWho, j: JobCost, today: string): Promise<void> {
  const settings = await lockBooks(trx);
  if (settings.books === "elsewhere") return;
  const known = await trx.selectFrom("accounting_jobs").select("rev").where("id", "=", j.jobId).executeTakeFirst();
  if (known && Number(known.rev) >= j.rev) return;
  const row = { number: j.jobNumber?.trim() ?? "", customer: j.customer?.trim() || null, status: j.status, rev: j.rev };
  await trx.insertInto("accounting_jobs").values({ id: j.jobId, ...row }).onConflict((c) => c.column("id").doUpdateSet({ ...row, updated_at: new Date() })).execute();

  const held = await sql<{ account_id: string; at: string }>`
    select l.account_id, sum(l.home_debit - l.home_credit) as at from accounting_lines l join accounting_entries e on e.id = l.entry_id
     where e.source_kind = 'builds:job' and e.source_id = ${j.jobId} group by l.account_id`.execute(trx);
  const now = new Map(held.rows.map((r) => [r.account_id, Number(r.at)]));
  const want = placed(j, who.home);
  const lines = [];
  for (const role of ROLES) {
    const account = (await accountOfRole(trx, role)).id;
    const move = roundMoneyAmount((want[role] ?? 0) - (now.get(account) ?? 0), who.home);
    if (move) lines.push({ account_id: account, ...(move > 0 ? { debit: move } : { credit: -move }) });
  }
  if (!lines.length) return;
  // A job from before the books started brings its cost in on their first day.
  const on = await openDay(trx, j.on < settings.starts_on ? settings.starts_on : j.on, today);
  await postEntry(trx, log, {
    ...who, date: on, currency: who.home, kind: "job", source: { kind: "builds:job", id: j.jobId },
    memo: `Job ${row.number || "without a number"}${row.customer ? `, ${row.customer}` : ""}: ${j.status === "closed" ? "closed" : j.status === "cancelled" ? "cancelled" : "cost so far"}${j.not_costed.length ? `; not costed: ${j.not_costed.join(", ")}` : ""}`,
    lines,
  });
}

export function registerJobCosts(): void {
  // SAYS-WHY: every entry the books make says in its memo what it is for (postEntry in ledger.ts).
  keepAccountingEvent(JOB_COST_EVENT, async (payload) => {
    const j = JobCost.parse(payload);
    if (!(await accountingOn(j.orgId))) return;
    const who = { orgId: j.orgId, userId: null, home: await platform().money.currency(j.orgId) };
    const today = await platform().accounts.dayFor(null);
    const db = (await platform().tenants.getDb(j.orgId)) as Db;
    await change(db, who, (trx, log) => takeJobCost(trx, log, who, j, today));
  });
}
