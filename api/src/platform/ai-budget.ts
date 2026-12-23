// A provider's monthly budget (core_ai_providers.monthly_budget_cents) is a
// cap, not a label: a call that would be sent to a connection that has already
// spent it is refused before any money moves, in the "usage limit" family, so
// the router asks the next connection the workspace lists (a free one) and a
// caller with nowhere else to go says so in plain words.
import { sql, type Kysely } from "kysely";
import { aiRefusal } from "@cobblr/platform-contract/ai-refusal";

/** What this provider has cost since the first of this month (UTC), the same
 *  figure the AI log sums. A cached reply costs nothing and counts as zero. */
export async function spentThisMonthCents(db: Kysely<any>, providerId: string, now = new Date()): Promise<number> {
  const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const r = await sql<{ spent: string | null }>`select coalesce(sum(cost_cents), 0)::text as spent from core_ai_calls where provider_id = ${providerId} and cached = false and invoked_at >= ${monthStart}`.execute(db);
  return Number(r.rows[0]?.spent ?? 0);
}

const dollars = (cents: number) => "$" + (cents / 100).toFixed(2);

/** Throws the refusal when the connection's month is spent. A connection with
 *  no budget set never reads the log. */
export async function refuseIfOverBudget(
  row: { monthly_budget_cents?: number | null; provider_id: string },
  label: string,
  spent: () => Promise<number>,
  model?: string,
): Promise<void> {
  const budget = row.monthly_budget_cents;
  if (budget == null || budget <= 0) return;
  const used = await spent();
  if (used < budget) return;
  throw aiRefusal(
    "provider_error",
    `${label} has used its monthly budget (${dollars(used)} of ${dollars(budget)}), so this call was not sent. Raise the budget under AI settings; it starts again on the 1st.`,
    { reason: "quota", providerId: row.provider_id, providerLabel: label, ...(model ? { model } : {}) },
  );
}
