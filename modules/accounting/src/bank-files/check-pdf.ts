import { platform } from "@cobblr/platform-contract";
// Vendor checks on US Letter 3-per-page stock: the check in one third, a
// vendor stub and a file stub in the other two.
import { PDFDocument, StandardFonts, fill, grayscale, popGraphicsState, pushGraphicsState, rectangle, setFillingGrayscaleColor, type PDFFont, type PDFPage } from "pdf-lib";
import { printableIn } from "../statement-pdf.js";
import { dateParts, wholeCents } from "./fields.js";
import { MICR_GLYPHS } from "./micr-glyphs.js";

export interface CheckLayout { position: "top" | "middle" | "bottom"; micr: boolean; signature_line: boolean; offset_x: number; offset_y: number /* points, printer alignment */ }
export const DEFAULT_CHECK_LAYOUT: CheckLayout = { position: "top", micr: false, signature_line: true, offset_x: 0, offset_y: 0 };
export interface CheckToPrint { number: number; date: string; payee: string; payee_address?: string | null; amount: number; memo?: string; stub: Array<{ number: string; date: string; amount: number }>; void?: boolean }
export interface CheckBank { shop_name: string; shop_address?: string | null; bank_name: string; routing: string; account: string }

const ONES = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve", "thirteen", "fourteen", "fifteen", "sixteen", "seventeen", "eighteen", "nineteen"];
const TENS = ["", "", "twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety"];

function upToThousand(n: number): string {
  const rest = n % 100;
  const tail = rest === 0 ? "" : rest < 20 ? ONES[rest]! : `${TENS[Math.floor(rest / 10)]!}${rest % 10 ? `-${ONES[rest % 10]!}` : ""}`;
  return [n >= 100 ? `${ONES[Math.floor(n / 100)]!} hundred` : "", tail].filter(Boolean).join(" ");
}

export function amountInWords(amount: number): string {
  const cents = wholeCents(amount);
  if (cents < 0 || cents > 99_999_999_999) throw new Error(`The amount ${amount} cannot be written on a check.`);
  const dollars = Math.floor(cents / 100);
  const parts = ([[1_000_000, " million"], [1000, " thousand"], [1, ""]] as const).flatMap(([size, name]) => {
    const group = Math.floor(dollars / size) % 1000;
    return group ? [`${upToThousand(group)}${name}`] : [];
  });
  const words = parts.join(" ") || "zero";
  return `${words[0]!.toUpperCase()}${words.slice(1)} and ${String(cents % 100).padStart(2, "0")}/100`;
}

function micrFields(bank: { routing: string; account: string }, number: number): { check: string; transit: string; onUs: string } {
  if (!Number.isSafeInteger(number) || number < 1 || number > 9_999_999_999) throw new Error(`"${number}" is not a check number.`);
  if (!/^\d{9}$/.test(bank.routing)) throw new Error("The routing number must be 9 digits.");
  const account = bank.account.replace(/ /g, "");
  if (!/^[\d-]{1,17}$/.test(account)) throw new Error("The account number must be up to 17 digits and hyphens.");
  return { check: `C${String(number).padStart(6, "0")}C`, transit: `A${bank.routing}A`, onUs: `${account.replace(/-/g, "D")}C` };
}

export function micrLine(bank: { routing: string; account: string }, number: number): string {
  const f = micrFields(bank, number);
  return `${f.check} ${f.transit} ${f.onUs}`;
}

// Points. The stubs are 3.5 in. and 4 in. and the check 3.5 in., in page order.
const [WIDTH, HEIGHT, , EDGE] = [612, 792, 252, 36];
const SECTIONS = {
  top: { check: 540, stubs: [[288, 252], [0, 288]] },
  middle: { check: 288, stubs: [[540, 252], [0, 288]] },
  bottom: { check: 0, stubs: [[540, 252], [252, 288]] },
} as const;

// E-13B: a 0.013 in. grid, 0.125 in. pitch, position 1 ending 5/16 in. from the right edge.
const [UNIT, PITCH, FIRST_EDGE, BASELINE] = [0.936, 9, 22.5, 13.5];
// The position (counted from the right) where each field's rightmost character sits.
const [ON_US_AT, TRANSIT_AT, CHECK_NUMBER_AT] = [14, 33, 45];

function drawMicr(page: PDFPage, text: string, position: number, dx: number, y: number) {
  [...text].reverse().forEach((char, i) => {
    const rows = MICR_GLYPHS[char]!;
    const left = dx + WIDTH - FIRST_EDGE - (position - 1 + i) * PITCH - rows[0]!.length * UNIT;
    page.pushOperators(pushGraphicsState(), setFillingGrayscaleColor(0),
      // One path for the whole character, so no seams print between cells.
      ...rows.flatMap((row, r) => [...row.matchAll(/X+/g)].map((run) => rectangle(left + run.index * UNIT, y + BASELINE + (8 - r) * UNIT, run[0].length * UNIT, UNIT))),
      fill(), popGraphicsState());
  });
}

// MONEY-OK: the figures a bank reads off a check: dollars, always with both cents, whatever language the person reads in
const figures = (amount: number) => new Intl.NumberFormat("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(wholeCents(amount) / 100);
const usDate = (day: string) => { const { y, m, d } = dateParts(day); return `${m}/${d}/${y}`; };

export async function checksPdf(checks: CheckToPrint[], bank: CheckBank, layout: CheckLayout): Promise<Uint8Array> {
  await platform().recordAccess.assertPaperReadable({ checks, bank });
  const pdf = await PDFDocument.create();
  pdf.setTitle("Checks");
  const font = await pdf.embedFont(StandardFonts.Helvetica), bold = await pdf.embedFont(StandardFonts.HelveticaBold);
  const printable = printableIn(font);
  const section = SECTIONS[layout.position];
  const dx = layout.offset_x, dy = layout.offset_y;

  for (const c of checks) {
    if (wholeCents(c.amount) < (c.void ? 0 : 1)) throw new Error(`Check ${c.number} has an amount that is not above 0.`);
    const words = amountInWords(c.amount), money = figures(c.amount), date = usDate(c.date);
    const page = pdf.addPage([WIDTH, HEIGHT]);
    /** Shrinks to the width first; only then is anything cut. */
    const draw = (value: string, x: number, y: number, size = 10, width = WIDTH - x - EDGE, f: PDFFont = font, right = false) => {
      let t = printable(value.replace(/\s+/g, " ").trim()), s = size;
      while (s > 6 && f.widthOfTextAtSize(t, s) > width) s -= 0.5;
      if (f.widthOfTextAtSize(t, s) > width) {
        while (t && f.widthOfTextAtSize(`${t}...`, s) > width) t = t.slice(0, -1);
        t = `${t}...`;
      }
      page.drawText(t, { x: dx + x + (right ? width - f.widthOfTextAtSize(t, s) : 0), y: dy + y, size: s, font: f });
    };
    const rule = (x: number, y: number, to: number) => page.drawLine({ start: { x: dx + x, y: dy + y }, end: { x: dx + to, y: dy + y }, thickness: 0.6 });
    const address = (value: string | null | undefined) => (value ?? "").split("\n").map((l) => l.trim()).filter(Boolean).slice(0, 4);

    const base = section.check;
    draw(bank.shop_name, EDGE, base + 226, 11, 220, bold);
    address(bank.shop_address).forEach((l, i) => draw(l, EDGE, base + 214 - i * 10, 8, 220));
    draw(bank.bank_name, 270, base + 226, 9, 200);
    draw(String(c.number), 480, base + 226, 12, 96, bold, true);
    draw("DATE", 440, base + 196, 7);
    draw(date, 470, base + 196, 10);
    rule(468, base + 193, 576);
    draw("PAY TO THE", EDGE, base + 170, 7);
    draw("ORDER OF", EDGE, base + 162, 7);
    draw(c.payee, 92, base + 163, 11, 370);
    rule(90, base + 160, 468);
    draw("$", 474, base + 163, 11);
    draw(`**${money}`, 484, base + 163, 11, 92, bold);
    const spelled = `${words} `;
    const room = 480;
    const stars = Math.max(0, Math.floor((room - font.widthOfTextAtSize(spelled, 10)) / font.widthOfTextAtSize("*", 10)));
    draw(spelled + "*".repeat(stars), EDGE, base + 138, 10, room);
    draw("DOLLARS", 528, base + 138, 8);
    rule(EDGE, base + 135, 524);
    [c.payee, ...address(c.payee_address)].forEach((l, i) => draw(l, 72, base + 114 - i * 11, 9, 260));
    if (c.memo) draw(`MEMO ${c.memo}`, EDGE, base + 56, 9, 290);
    if (layout.signature_line && !c.void) {
      rule(360, base + 58, 576);
      draw("AUTHORIZED SIGNATURE", 360, base + 49, 6);
    }
    if (c.void) page.drawText("VOID", { x: dx + 200, y: dy + base + 80, size: 96, font: bold, color: grayscale(0.4), opacity: 0.6 });
    if (layout.micr) {
      const m = micrFields(bank, c.number);
      drawMicr(page, m.onUs, ON_US_AT, dx, dy + base);
      drawMicr(page, m.transit, TRANSIT_AT, dx, dy + base);
      drawMicr(page, m.check, CHECK_NUMBER_AT, dx, dy + base);
    }

    section.stubs.forEach(([bottom, height], copy) => {
      const top = bottom + height;
      draw(`${bank.shop_name} - ${copy ? "File copy" : "Vendor copy"}${c.void ? " - VOID" : ""}`, EDGE, top - 24, 10, 380, bold);
      draw(`Check ${c.number}   ${date}`, 420, top - 24, 10, 156, font, true);
      draw(`${c.payee}${c.memo ? `   ${c.memo}` : ""}`, EDGE, top - 40, 9);
      draw("Number", EDGE, top - 58, 9, 200, bold);
      draw("Date", 260, top - 58, 9, 80, bold);
      draw("Amount", 476, top - 58, 9, 100, bold, true);
      const slots = Math.floor((height - 100) / 12);
      const listed = c.stub.length > slots ? c.stub.slice(0, slots - 1) : c.stub;
      listed.forEach((line, i) => {
        const y = top - 72 - i * 12;
        draw(line.number, EDGE, y, 9, 200);
        draw(usDate(line.date), 260, y, 9, 80);
        draw(figures(line.amount), 476, y, 9, 100, font, true);
      });
      if (listed.length < c.stub.length) draw(`and ${c.stub.length - listed.length} more`, EDGE, top - 72 - listed.length * 12, 9);
      draw(`Check total ${money}`, 376, bottom + 20, 10, 200, bold, true);
    });
  }
  return pdf.save();
}
