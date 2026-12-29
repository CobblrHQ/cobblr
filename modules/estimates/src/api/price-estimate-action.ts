// Price an estimate (estimates:price-estimate): the handler its manifest entry names. Wired in ./index.ts.
import { platform, requireActionEntity } from "@cobblr/platform-contract";
import { formatStoredMoney, formatUnitPrice } from "@cobblr/platform-contract/money";
import { getEstimate, numbersOf, priced } from "../estimates.js";
import { priceQuantity, ratesFrom } from "../pricing.js";
import { Refusal } from "../refusal.js";
import { workCentres } from "../work-centres.js";
import { answered } from "./answered.js";

const number = (v: unknown) => (v === undefined || v === null || v === "" ? undefined : Number(v));

export function registerPriceEstimateAction(): void {
  platform().actions.registerHandler("estimates.price-estimate", answered((ctx) => requireActionEntity(ctx).id, async ({ db, id, args, who }) => {
    const row = await getEstimate(db, id);
    const { prices, missing } = await priced(db, row, who);
    const qty = number(args.quantity);
    if (qty !== undefined && !(Number.isInteger(qty) && qty > 0)) throw new Refusal("invalid", "A quantity is a whole number above zero.", 400);
    const shown = qty === undefined ? prices : [prices.find((p) => p.qty === qty) ?? priceQuantity(numbersOf(row), qty, ratesFrom(await workCentres(db, { who })))];
    return { currency: row.currency, status: row.status, prices: shown, missing, summary: shown.map((p) => `${p.qty} at ${formatUnitPrice(p.unit_price, { currency: row.currency })} each, ${formatStoredMoney(p.total, "amount", { currency: row.currency })} in all`).join("; ") };
  }));
}
