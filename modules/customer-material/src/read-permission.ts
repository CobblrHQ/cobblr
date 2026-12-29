import { platform } from "@cobblr/platform-contract";
import { withHiddenPriceDerivatives } from "@cobblr/platform-contract/field-scope-projection";
import { blindWrites } from "@cobblr/platform-contract/blind-write";
import { Refused } from "./refused.js";

export async function custodyHiddenFields(orgId: string, userId: string | null, hiddenByWire: readonly string[] = []): Promise<Set<string>> {
  const admin = userId ? await platform().auth.userHasRole({ orgId, userId, minRole: "admin" }) : false;
  const hidden = new Set(await platform().entities.hiddenFields(orgId, "customer-material:receipt", { ...(userId ? { userId } : {}), role: admin ? "admin" : "member" }));
  for (const field of hiddenByWire) hidden.add(field);
  const aliases: Record<string, string[]> = {
    customer_name: ["customer"], packing_slip: ["their_packing_slip"],
    qty_received: ["received"], qty_processed: ["processed"], qty_returned: ["returned", "returned_before"],
    qty_scrapped: ["scrapped"], qty_short: ["short"], qty_consumed: ["consumed"],
    qty_damaged: ["damaged_on_arrival"], qty_here: ["here", "still_here"], operation: ["at_operation"],
    reason: ["reasons"], return_number: ["number"],
  };
  for (const [field, names] of Object.entries(aliases)) if (hidden.has(field)) for (const name of names) hidden.add(name);
  return new Set(withHiddenPriceDerivatives(hidden));
}

export function refuseCustodyWrite(body: Record<string, unknown>, hidden: ReadonlySet<string>): void {
  const named = blindWrites({}, body, hidden)[0] ?? Object.keys(body).find((field) => hidden.has(field));
  if (named) throw new Refused("field_not_writable", `"${named}" is hidden from you, so it cannot be written.`, 403);
  for (const [key, value] of Object.entries(body)) {
    let nested = value;
    if (typeof nested === "string" && ["lines", "customer", "metadata"].includes(key)) {
      try { nested = JSON.parse(nested); } catch { continue; }
    }
    for (const child of Array.isArray(nested) ? nested : [nested]) {
      if (child && typeof child === "object") refuseCustodyWrite(child as Record<string, unknown>, hidden);
    }
  }
}
