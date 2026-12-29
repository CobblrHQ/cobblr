import { Refused } from "./refused.js";

export function keepInvoicedBasis(line: { qty_invoiced: string | number; price_basis: string }, basis: unknown): void {
  if (basis !== undefined && basis !== line.price_basis && Number(line.qty_invoiced) > 0) {
    throw new Refused("basis_invoiced", "Some of this line is already invoiced, so its price stays per piece or per lot as agreed. Add a new line for work priced differently.");
  }
}
