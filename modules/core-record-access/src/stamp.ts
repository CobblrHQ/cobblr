import { existsSync } from "node:fs";
import { Worker } from "node:worker_threads";
import type { PdfStamper } from "@cobblr/platform-contract/record-access";

const AT_ONCE = 2;
const LINE = 20;
let active = 0;
const waiting: Array<() => void> = [];

/** A place at the stamp, in turn: a floor printing its travellers at once waits
 *  a moment, and is never sent away for it. */
async function takeTurn(): Promise<void> {
  if (active < AT_ONCE) {
    active++;
    return;
  }
  if (waiting.length >= LINE) throw new Error("PDF stamping is busy. Try again shortly.");
  await new Promise<void>((go) => waiting.push(go));
}
function giveTurn(): void {
  const next = waiting.shift();
  if (next) next();
  else active--;
}

export const stampPdf: PdfStamper = async (pdf, labels) => {
  if (pdf.byteLength > 16 * 1024 * 1024) throw new Error("This PDF is too large to stamp safely.");
  await takeTurn();
  let worker: Worker | undefined;
  try {
    const built = new URL("./stamp-worker.js", import.meta.url);
    const made = new Worker(existsSync(built) ? built : new URL("./stamp-worker.ts", import.meta.url), {
      execArgv: [],
      workerData: { pdf, labels },
      resourceLimits: { maxOldGenerationSizeMb: 128, maxYoungGenerationSizeMb: 16, stackSizeMb: 4 },
    });
    worker = made;
    return await new Promise<Uint8Array>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("This PDF took too long to stamp safely.")), 10_000);
      made.once("message", (result: Uint8Array) => {
        clearTimeout(timer);
        if (result.byteLength > 32 * 1024 * 1024) reject(new Error("The stamped PDF is too large."));
        else resolve(result);
      });
      made.once("error", () => {
        clearTimeout(timer);
        reject(new Error("This PDF could not be stamped safely."));
      });
      made.once("exit", () => {
        clearTimeout(timer);
        reject(new Error("The PDF worker stopped before finishing."));
      });
    });
  } finally {
    await worker?.terminate();
    giveTurn();
  }
};
