// The customer's own purchase order number, wherever an order keeps it. It is
// one of the order's custom values: `customer_po` is written by Sales, the
// others are what a shop's own field for it is usually called.
const NAMES = ["customer_po", "po_number", "purchase_order", "po"] as const;

export function customerPoOf(metadata: unknown): string | null {
  const m = (metadata ?? {}) as Record<string, unknown>;
  for (const k of NAMES) {
    // An emptied customer_po says there is none, whatever another field holds.
    if (k === "customer_po" && m[k] === "") return null;
    const v = typeof m[k] === "string" || typeof m[k] === "number" ? String(m[k]).trim() : "";
    if (v) return v;
  }
  return null;
}
