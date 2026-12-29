// What one unit of a currency was worth in the workspace's own on a day, from
// the platform's rates. Asked for many units at once, so rounding to cents
// does not cost the rate its digits.
import { platform } from "@cobblr/platform-contract";
import { LedgerRefused } from "./ledger.js";

const UNITS = 1_000_000;

export async function rateOn(orgId: string, currency: string, home: string, day: string): Promise<number> {
  if (currency === home) return 1;
  const t = await platform().money.total(orgId, [{ value: { amount: UNITS, currency }, day }], home);
  if (!(t.amount > 0) || Object.keys(t.excluded).length) throw new LedgerRefused("no_rate", `There is no exchange rate for ${currency} on ${day}. Say how much one ${currency} is worth in ${home}.`, 400);
  return t.amount / UNITS;
}
