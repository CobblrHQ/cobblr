import { platform } from "@cobblr/platform-contract";
// What goes back in the box with a customer's parts: their part numbers and
// their PO, how many are in it, and an honest account of every piece that is
// not (scrapped, missing), with why.

import { withoutHiddenFields } from "@cobblr/platform-contract/field-scope-projection";
import { quantityWithUnit } from "@cobblr/platform-contract/plural";
import { PDFDocument, StandardFonts } from "pdf-lib";

export interface PackingListLine {
  part_number: string | null;
  description: string;
  unit: string;
  service: string | null;
  received: number;
  /** In this box. */
  returned: number;
  /** Of those, how many the work was done on. */
  processed: number;
  /** Sent back before this box. */
  returned_before: number;
  scrapped: number;
  short: number;
  consumed?: number;
  damaged_on_arrival: number;
  damage_note: string | null;
  reasons: string[];
  still_here: number;
}

export interface PackingList {
  shop: string;
  number: string;
  receipt_number: string;
  customer: string;
  customer_po: string | null;
  their_packing_slip: string | null;
  returned_on: string;
  carrier: string | null;
  tracking_number: string | null;
  notes: string | null;
  lines: PackingListLine[];
}

const n = (qty: number, unit: string) => (unit === "each" ? String(qty) : quantityWithUnit(qty, unit));

export function packingListText(list: PackingList, hidden: ReadonlySet<string> = new Set()): string {
  const p = withoutHiddenFields(list, hidden) as PackingList;
  const out = [p.shop ?? "", p.number ? `Packing list ${p.number}` : "Packing list", "", ...(p.customer ? [`Customer: ${p.customer}`] : [])];
  if (p.customer_po) out.push(`Your PO: ${p.customer_po}`);
  if (p.their_packing_slip) out.push(`Your packing slip: ${p.their_packing_slip}`);
  if (p.receipt_number) out.push(`Our receipt: ${p.receipt_number}`);
  if (p.returned_on) out.push(`Date: ${p.returned_on}`);
  if (p.carrier || p.tracking_number) out.push(`Shipped: ${[p.carrier, p.tracking_number].filter(Boolean).join(" ")}`);
  for (const l of p.lines ?? []) {
    out.push("", `${l.part_number ? `${l.part_number}: ` : ""}${l.description ?? ""}`);
    if (l.returned !== undefined) out.push(`  In this shipment: ${n(l.returned, l.unit)}${l.processed < l.returned ? ` (${n(l.processed, l.unit)} processed, ${n(l.returned - l.processed, l.unit)} not processed)` : ""}`);
    if (l.service) out.push(`  Work done: ${l.service}`);
    if (l.received !== undefined) out.push(`  Received from you: ${n(l.received, l.unit)}`);
    if (l.returned_before) out.push(`  Returned earlier: ${n(l.returned_before, l.unit)}`);
    if (l.damaged_on_arrival) out.push(`  Damaged when it arrived: ${n(l.damaged_on_arrival, l.unit)}${l.damage_note ? ` (${l.damage_note})` : ""}`);
    if (l.scrapped) out.push(`  Scrapped: ${n(l.scrapped, l.unit)}`);
    if (l.consumed) out.push(`  Consumed on job: ${n(l.consumed, l.unit)}`);
    if (l.short) out.push(`  Missing: ${n(l.short, l.unit)}`);
    for (const r of l.reasons ?? []) out.push(`    ${r}`);
    if (l.still_here) out.push(`  Still with us: ${n(l.still_here, l.unit)}`);
  }
  if (p.notes) out.push("", p.notes);
  return out.join("\n");
}

export async function packingListPdf(p: PackingList, hidden: ReadonlySet<string> = new Set()): Promise<Uint8Array> {
  await platform().recordAccess.assertPaperReadable(p);
  const pdf = await PDFDocument.create();
  pdf.setTitle(hidden.has("number") ? "Packing list" : `Packing list ${p.number}`);
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const size: [number, number] = [612, 792];
  let page = pdf.addPage(size);
  let y = size[1] - 48;
  // A character the font cannot draw stays visible as its code, never dropped.
  const printable = (s: string) => [...s].map((c) => { try { font.encodeText(c); return c; } catch { return `\\u{${c.codePointAt(0)!.toString(16)}}`; } }).join("");
  const draw = (text: string, pt: number) => {
    if (y < 48) { page = pdf.addPage(size); y = size[1] - 48; }
    page.drawText(text, { x: 48, y, font, size: pt });
    y -= pt + 6;
  };
  for (const [i, row] of packingListText(p, hidden).split("\n").entries()) {
    const pt = i < 2 ? 16 : 10;
    let line = "";
    for (const c of printable(row)) {
      if (font.widthOfTextAtSize(line + c, pt) > size[0] - 96) { draw(line, pt); line = ""; }
      line += c;
    }
    draw(line, pt);
  }
  return pdf.save();
}
