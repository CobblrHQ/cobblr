import { withHiddenPriceDerivatives } from "@cobblr/platform-contract/field-scope-projection";
import { ActionRefusal } from "@cobblr/platform-contract/action-refusal";

export function assertCompletePaper(data: unknown, hidden: ReadonlySet<string>): void {
  if (!hidden.size) return;
  hidden = withHiddenPriceDerivatives(hidden);
  const aliases: Record<string, string[]> = {
    part: ["name", "part_label"], price: ["unit_price"], reference: ["order_number", "customer_po"], title: ["name", "description"],
    payee: ["party_name", "name"], customer: ["customer_name"],
    po_number: ["customer_po"], summary: ["results"],
  };
  const seen = new WeakSet<object>();
  const includesHidden = (value: unknown): boolean => {
    if (!value || typeof value !== "object" || seen.has(value)) return false;
    seen.add(value);
    return Object.entries(value).some(([key, child]) => hidden.has(key) || (aliases[key] ?? []).some((field) => hidden.has(field)) || includesHidden(child));
  };
  if (data === undefined || includesHidden(data)) throw new ActionRefusal("This document needs fields you cannot read. Ask a workspace owner or someone allowed to read all its fields to prepare it.");
}
