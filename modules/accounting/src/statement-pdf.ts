import { platform } from "@cobblr/platform-contract";
// A customer's statement as a page they can be sent: what stood before, what
// happened, what is owed and how late it is.
import { PDFDocument, StandardFonts, type PDFFont } from "pdf-lib";
import { formatStoredMoney } from "@cobblr/platform-contract/money";
import type { Statement } from "./items.js";

const KIND = { void: "Void", invoice: "Invoice", bill: "Bill", credit: "Credit", payment: "Payment", refund: "Refund" } as const;
const [WIDTH, HEIGHT, EDGE] = [595.28, 841.89, 48];

/** What the font can't write is shown as its code, never dropped. */
export const printableIn = (font: PDFFont) => (s: string) => [...s].map((c) => { try { font.encodeText(c); return c; } catch { return `\\u{${c.codePointAt(0)!.toString(16)}}`; } }).join("");

export async function statementPdf(s: Statement, shop: string): Promise<Uint8Array> {
  await platform().recordAccess.assertPaperReadable(s);
  const pdf = await PDFDocument.create();
  pdf.setTitle(`Statement for ${s.party_name}, ${s.to}`);
  const font = await pdf.embedFont(StandardFonts.Helvetica), bold = await pdf.embedFont(StandardFonts.HelveticaBold);
  const printable = printableIn(font);
  const money = (n: number) => formatStoredMoney(n, "amount", { currency: s.currency, locale: "en" }) ?? String(n);
  let page = pdf.addPage([WIDTH, HEIGHT]);
  let y = HEIGHT - EDGE;
  const room = (h: number) => { if (y - h < EDGE) { page = pdf.addPage([WIDTH, HEIGHT]); y = HEIGHT - EDGE; } };
  const fit = (text: string, f: PDFFont, size: number, width: number) => {
    let t = printable(text);
    if (f.widthOfTextAtSize(t, size) <= width) return t;
    while (t && f.widthOfTextAtSize(`${t}...`, size) > width) t = t.slice(0, -1);
    return `${t}...`;
  };
  const line = (text: string, size = 10, f = font) => { room(size + 6); page.drawText(fit(text, f, size, WIDTH - 2 * EDGE), { x: EDGE, y: y - size, size, font: f }); y -= size + 6; };
  /** Cells as [text, left edge, width, right-aligned]. */
  const row = (cells: Array<[string, number, number, boolean?]>, f = font) => {
    room(16);
    for (const [text, x, width, right] of cells) {
      const t = fit(text, f, 9, width);
      page.drawText(t, { x: EDGE + x + (right ? width - f.widthOfTextAtSize(t, 9) : 0), y: y - 9, size: 9, font: f });
    }
    y -= 16;
  };
  line(shop, 16, bold);
  line(`Statement ${s.from} to ${s.to}`, 12);
  y -= 8;
  line(s.party_name, 11, bold);
  for (const l of (s.party_address ?? "").split("\n")) if (l.trim()) line(l.trim());
  y -= 10;
  row([["Date", 0, 60], ["What", 64, 180], ["Due", 250, 60], ["Amount", 316, 85, true], [`Balance (${s.currency})`, 406, 93, true]], bold);
  row([[s.from, 0, 60], ["Balance before", 64, 180], [money(s.opening), 406, 93, true]]);
  for (const r of s.rows) row([[r.date, 0, 60], [`${KIND[r.kind]}${r.number ? ` ${r.number}` : ""}`, 64, 180], [r.due_on ?? "", 250, 60], [money(r.amount), 316, 85, true], [money(r.balance), 406, 93, true]]);
  y -= 4;
  row([[s.side === "receivable" ? "Balance owed" : "Balance", 64, 180], [money(s.closing), 406, 93, true]], bold);
  if (s.open.length) {
    y -= 14;
    row([["Still open", 0, 240], ["Due", 250, 60], ["Days late", 316, 85, true], ["Open", 406, 93, true]], bold);
    for (const o of s.open) row([[o.number || o.date, 0, 240], [o.due_on ?? "", 250, 60], [o.days_late ? String(o.days_late) : "", 316, 85, true], [money(o.open), 406, 93, true]]);
  }
  return pdf.save();
}
