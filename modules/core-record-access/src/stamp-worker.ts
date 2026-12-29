// A label's banner on every page of a PDF, top and bottom, over whatever the
// page already holds: a white strip first, so the words can always be read.
import { parentPort, workerData } from "node:worker_threads";
import { PDFDocument, StandardFonts, degrees, rgb } from "pdf-lib";
import type { PdfStamper } from "@cobblr/platform-contract/record-access";

const SIZE = 10;
const STRIP = 16;

/** The standard fonts hold Latin-1 only; anything else would throw. */
const printable = (s: string) => s.replace(/[^\x20-\x7e\xa0-\xff]/g, "?");

const stampPdf: PdfStamper = async (pdf, labels) => {
  const doc = await PDFDocument.load(pdf);
  if (doc.getPageCount() > 500) throw new Error("This PDF has too many pages to stamp safely.");
  const font = await doc.embedFont(StandardFonts.HelveticaBold);
  const words = printable(labels.map((l) => l.banner).join("  |  "));
  for (const page of doc.getPages()) {
    const { x, y, width, height } = page.getCropBox();
    const turned = ((page.getRotation().angle % 360) + 360) % 360;
    // The page as a person reads it: a drawing is often a portrait sheet
    // turned on its side, and a banner laid on the unturned page reads up it.
    const across = turned % 180 === 0 ? width : height;
    const down = turned % 180 === 0 ? height : width;
    const at = (u: number, v: number) =>
      turned === 90 ? { x: x + width - v, y: y + u } : turned === 180 ? { x: x + width - u, y: y + height - v } : turned === 270 ? { x: x + v, y: y + height - u } : { x: x + u, y: y + v };
    const size = Math.min(SIZE, (SIZE * (across - 12)) / Math.max(1, font.widthOfTextAtSize(words, SIZE)));
    const left = (across - font.widthOfTextAtSize(words, size)) / 2;
    for (const v of [0, down - STRIP]) {
      page.drawRectangle({ ...at(0, v), width: across, height: STRIP, color: rgb(1, 1, 1), rotate: degrees(turned) });
      page.drawText(words, { ...at(left, v + 4.5), size, font, color: rgb(0, 0, 0), rotate: degrees(turned) });
    }
  }
  return doc.save();
};

if (parentPort) {
  stampPdf(workerData.pdf, workerData.labels).then(
    (pdf) => parentPort!.postMessage(pdf),
    () => { throw new Error("This PDF could not be stamped safely."); },
  );
}
