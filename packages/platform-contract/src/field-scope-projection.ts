export function withHiddenPriceDerivatives(hidden: ReadonlySet<string>): ReadonlySet<string> {
  const hidesPrices = hidden.has("unit_price") || hidden.has("price_basis");
  const hidesCosts = hidden.has("cost") || hidden.has("costs");
  if (!hidesPrices && !hidesCosts) return hidden;
  return new Set([
    ...hidden,
    ...(hidesPrices ? ["total", "subtotal", "total_price", "line_total", "invoice", "invoices", "order_id", "sales_order_id"] : []),
    ...(hidesCosts ? ["cost", "costs", "cost_rate", "labour_rate", "machine_rate", "setup_rate", "outside_cost"] : []),
  ]);
}

const plain = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v) && !(v instanceof Date) && !Buffer.isBuffer(v);

/** What an answer says about itself, outside any record: a workspace that hides
 *  its own field called "total" still gets the total of a list. */
const ANSWER_KEYS: ReadonlySet<string> = new Set(["ok", "error", "code", "message", "summary", "data", "items", "total", "count", "metadata", "fields", "custom_fields"]);
const CONTAINERS: ReadonlySet<string> = new Set(["metadata", "fields", "custom_fields"]);

/** Take the hidden fields out of a record and everything inside it. `answer`
 *  is a whole response: the keys that wrap its records stay. For a reader who
 *  may not see prices, "total" stays only beside a list of items, where it
 *  counts them; anywhere else it may be money. */
export function withoutHiddenFields(body: unknown, hidden: ReadonlySet<string>, answer = false): unknown {
  if (hidden.size === 0) return body;
  const all = withHiddenPriceDerivatives(hidden);
  if (Array.isArray(body)) return body.map((x) => withoutHiddenFields(x, hidden, answer));
  if (!plain(body)) return body;
  const wrapping = answer && !("id" in body);
  const totalCounts = !(hidden.has("unit_price") || hidden.has("price_basis")) || Array.isArray(body.items);
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(body)) {
    if (all.has(k) && !(wrapping && ANSWER_KEYS.has(k) && (k !== "total" || totalCounts))) continue;
    if ((k === "markup_pct" || k === "markup_mode") && ["prices", "unit_price", "cost", "markup_pct"].some((field) => hidden.has(field))) continue;
    out[k] = withoutHiddenFields(v, hidden, wrapping && !CONTAINERS.has(k));
  }
  return out;
}
