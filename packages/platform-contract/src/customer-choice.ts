// "Which customer?" A name that was typed is held by more than one customer on
// file, or by one that may or may not be them. Sales asks and never picks; a
// form that sent the name shows these and sends back the chosen id, or says
// outright that it is a new customer. No imports, so a page can read it too.

export interface CustomerChoice {
  id: string;
  name: string;
  email: string | null;
  phone: string | null;
  /** Their newest order's number, or null when they have none. */
  last_order: string | null;
  last_order_on: string | null;
}

export const WHICH_CUSTOMER = "which_customer";

/** The choices a refusal carries, from an action's answer or a route's error body. */
export function customerChoices(refusal: unknown): CustomerChoice[] | null {
  const r = refusal as { code?: unknown; choices?: unknown; details?: { choices?: unknown } | null } | null;
  if (r?.code !== WHICH_CUSTOMER) return null;
  const list = Array.isArray(r.choices) ? r.choices : r.details?.choices;
  return Array.isArray(list) ? (list as CustomerChoice[]) : null;
}

/** Two typed names of one customer: case, outer spaces and doubled inner spaces do not count. The page's twin of the comparison Sales makes in its database. */
export const sameCustomerName = (a: string, b: string): boolean => plain(a) !== "" && plain(a) === plain(b);
const plain = (name: string) => name.replace(/\s+/g, " ").trim().toLowerCase();

/** What tells one customer of a name from another, in words. */
export function customerTellsApart(c: Pick<CustomerChoice, "email" | "phone" | "last_order" | "last_order_on">): string {
  const reach = [c.email, c.phone].filter(Boolean).join(", ") || "no email or phone";
  return `${reach}, ${c.last_order ? `last order ${c.last_order}${c.last_order_on ? ` on ${c.last_order_on}` : ""}` : "no orders yet"}`;
}
