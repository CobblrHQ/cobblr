import { keepAccountingEvent } from "./kept-events.js";
import { z } from "zod";
import { sql } from "kysely";
import { platform } from "@cobblr/platform-contract";
import { isRealDay } from "@cobblr/platform-contract/day";
import { roundMoneyAmount } from "@cobblr/platform-contract/money";
import type { Db, Trx } from "./db.js";
import type { ItemWho } from "./items.js";
import { accountOfRole, lockBooks, postEntry, type Log } from "./ledger.js";
import { accountingOn, openDay } from "./order-money.js";
import { rateOn } from "./rates.js";
import { change } from "./service.js";

export const StockCost = z.object({
  orgId: z.string(), ncrId: z.string().uuid(), rev: z.number().int().positive(),
  costs: z.array(z.object({ qty: z.number().positive(), unitCost: z.number().finite().nonnegative(), currency: z.string().length(3), on: z.string().refine(isRealDay) })),
});
export type StockCost = z.infer<typeof StockCost>;

export async function takeStockCost(trx: Trx, log: Log, who: ItemWho, state: StockCost, today: string, wanted: number): Promise<void> {
  const settings = await lockBooks(trx);
  if (settings.books === "elsewhere") return;
  const scrap = (await accountOfRole(trx, "scrap")).id;
  const held = await sql<{ at: string | null; rev: string | null }>`
    select sum(l.home_debit - l.home_credit)::text as at,
           max(split_part(e.source_key, ':', 4)::bigint)::text as rev
      from accounting_entries e join accounting_lines l on l.entry_id = e.id
     where e.source_kind = 'quality:ncr' and e.source_id = ${state.ncrId} and l.account_id = ${scrap}`.execute(trx);
  if (Number(held.rows[0]?.rev ?? 0) >= state.rev) return;
  const move = roundMoneyAmount(wanted - Number(held.rows[0]?.at ?? 0), who.home);
  if (!move) return;
  const on = state.costs.at(-1)!.on;
  await postEntry(trx, log, {
    ...who, date: await openDay(trx, on < settings.starts_on ? settings.starts_on : on, today), currency: who.home,
    kind: "goods", source: { kind: "quality:ncr", id: state.ncrId }, sourceKey: `quality:scrap:${state.ncrId}:${state.rev}`,
    memo: "Stock scrapped on a quality report",
    lines: [{ role: "scrap", ...(move > 0 ? { debit: move } : { credit: -move }) }, { role: "inventory_asset", ...(move > 0 ? { credit: move } : { debit: -move }) }],
  });
}

export function registerQualityCosts(): void {
  // SAYS-WHY: every entry the books make says in its memo what it is for (postEntry in ledger.ts).
  keepAccountingEvent("quality.stock.cost_changed", async (payload) => {
    const state = StockCost.parse(payload);
    if (!(await accountingOn(state.orgId))) return;
    const who = { orgId: state.orgId, userId: null, home: await platform().money.currency(state.orgId) };
    const today = await platform().accounts.dayFor(null);
    let wanted = 0;
    for (const c of state.costs) wanted += c.qty * c.unitCost * await rateOn(state.orgId, c.currency, who.home, c.on);
    const db = await platform().tenants.getDb(state.orgId) as Db;
    await change(db, who, (trx, log) => takeStockCost(trx, log, who, state, today, roundMoneyAmount(wanted, who.home)));
  });
}
