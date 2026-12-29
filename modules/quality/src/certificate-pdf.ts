import { platform } from "@cobblr/platform-contract";
// A certificate as a page to print, attach or email.

import { PDFDocument, rgb, StandardFonts, type PDFFont } from "pdf-lib";
import type { Certificate } from "./db.js";
import { certificateNumber } from "./rules.js";

const MARGIN = 54;
const PAGE: [number, number] = [612, 792];
const day = (d: Date | string) => new Date(d).toISOString().slice(0, 10);

/** What the page says, in order. Apart from the drawing, so a test reads the
 *  words and not the ink. */
export function certificateWords(c: Certificate): { size: number; bold?: boolean; indent?: number; gap?: number; text: string }[] {
  const out: ReturnType<typeof certificateWords> = [
    { size: 12, bold: true, text: c.shop_name },
    { size: 20, bold: true, gap: 10, text: c.title },
    { size: 10, text: `${certificateNumber(c.number)}, ${day(c.created_at)}` },
  ];
  if (c.voided_at) out.push({ size: 16, bold: true, gap: 8, text: `VOID ${day(c.voided_at)}: ${c.void_reason ?? ""}` });
  const fact = (label: string, v: string | null) => v && out.push({ size: 10, text: `${label}: ${v}` });
  out.push({ size: 4, text: "" });
  fact("Customer", c.customer);
  fact("Purchase order", c.po_number);
  fact("Our order", c.order_title === c.customer ? null : c.order_title);
  fact("Shipment", c.shipment);
  fact("Specification", c.spec);
  out.push({ size: 11, gap: 10, text: c.statement });
  for (const l of c.lines) {
    out.push({ size: 11, bold: true, gap: 10, text: `${l.qty} x ${l.description}` });
    if (l.lots.length) out.push({ size: 10, indent: 12, text: `Lot ${l.lots.join(", ")}` });
    for (const r of l.results) {
      out.push({ size: 10, indent: 12, text: `${r.number} ${r.plan}, ${day(r.date)}${r.lot ? `, lot ${r.lot}` : ""}: ${r.accepted_under ? `accepted as is under ${r.accepted_under}` : "passed"}` });
      if (c.show_results) for (const s of r.summary) out.push({ size: 9, indent: 24, text: s });
    }
  }
  out.push({ size: 11, gap: 28, bold: true, text: c.signed_name });
  if (c.signer_title) out.push({ size: 10, text: c.signer_title });
  out.push({ size: 10, text: `Signed ${day(c.created_at)}` });
  return out;
}

export async function certificatePdf(c: Certificate, orgId?: string): Promise<Uint8Array> {
  await platform().recordAccess.assertPaperReadable(c, orgId);
  const pdf = await PDFDocument.create();
  pdf.setTitle(`${c.title} ${certificateNumber(c.number)}`);
  // The same bytes for the same certificate, whenever it is drawn.
  pdf.setCreationDate(new Date(c.created_at));
  pdf.setModificationDate(new Date(c.voided_at ?? c.created_at));
  const plain = await pdf.embedFont(StandardFonts.Helvetica);
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold);
  let page = pdf.addPage(PAGE);
  let y = PAGE[1] - MARGIN;
  for (const w of certificateWords(c)) {
    const font = w.bold ? bold : plain;
    const x = MARGIN + (w.indent ?? 0);
    y -= w.gap ?? 0;
    for (const line of wrap(printable(w.text, font), font, w.size, PAGE[0] - MARGIN - x)) {
      if (y - w.size < MARGIN) {
        page = pdf.addPage(PAGE);
        y = PAGE[1] - MARGIN;
      }
      y -= w.size;
      page.drawText(line, { x, y, font, size: w.size, color: rgb(0.07, 0.09, 0.12) });
      y -= Math.max(4, w.size * 0.4);
    }
  }
  const pages = pdf.getPages();
  pages.forEach((p, i) => p.drawText(`${certificateNumber(c.number)}  ${i + 1} of ${pages.length}`, { x: MARGIN, y: 28, size: 8, font: plain, color: rgb(0.4, 0.43, 0.47) }));
  return pdf.save();
}

/** A character the built-in font lacks stays visible as its code, as an invoice
 *  prints it: a name with a hole in it is not the customer's name. */
const printable = (s: string, font: PDFFont) =>
  [...s.replace(/\s+/g, " ")].map((ch) => {
    try {
      font.encodeText(ch);
      return ch;
    } catch {
      return `\\u{${ch.codePointAt(0)!.toString(16)}}`;
    }
  }).join("");

function wrap(s: string, font: PDFFont, size: number, width: number): string[] {
  const lines: string[] = [];
  let line = "";
  for (const word of s.split(" ")) {
    const next = line ? `${line} ${word}` : word;
    if (font.widthOfTextAtSize(next, size) <= width) {
      line = next;
      continue;
    }
    if (line) lines.push(line);
    line = "";
    for (const ch of word) {
      if (font.widthOfTextAtSize(line + ch, size) > width) {
        lines.push(line);
        line = "";
      }
      line += ch;
    }
  }
  return [...lines, line];
}
