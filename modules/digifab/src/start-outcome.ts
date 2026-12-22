// What a start's answer means for the bed. A start has three results, never two: the printer started it, the printer
// refused it, or nothing was heard (a timeout, a dropped connection, a 5xx). Only a refusal may give the bed back as Clear;
// no answer keeps it Printing, because the part may be on the plate by now.
import { EdgeOffline, EdgeTimeout } from "@cobblr/platform-contract";
import { hasNoStartBehindIt } from "./drivers/before-start.js";
import { ReviewRequired } from "./drivers/job-review.js";
import { DriverSaid } from "./job-truth.js";

declare const refusedBrand: unique symbol;

/** Proof that a start never reached a printer. `withdrawStart` takes this and nothing else, so a caller cannot give a bed
 *  back on an error it has not classified. */
export interface RefusedStart { readonly [refusedBrand]: true; readonly why: string }

export type StartAnswer = "refused" | "unknown";

const NEVER_CONNECTED = /ECONNREFUSED|ENOTFOUND|EHOSTUNREACH|ENETUNREACH|EAI_AGAIN/i;

/** Read an error from a start as the printer's answer. Unknown is the default: only what clearly never reached the machine
 *  (our own check said no, a 4xx the manager answered, a bridge that is offline, a connection that was never made) is refused. */
export function answerOfStartError(e: unknown): StartAnswer {
  if (hasNoStartBehindIt(e)) return "refused";
  if (e instanceof EdgeTimeout) return "unknown";
  if (e instanceof EdgeOffline) return "refused";
  if (e instanceof ReviewRequired) return "refused";
  if (e instanceof DriverSaid) return e.status >= 400 && e.status < 500 && e.status !== 408 ? "refused" : "unknown";
  const raw = e instanceof Error ? e.message : String(e ?? "");
  const cause = e instanceof Error && e.cause instanceof Error ? e.cause.message : "";
  const text = `${raw} ${cause}`;
  if (/abort|timeout|timed out|ECONNRESET|socket hang up/i.test(text) || (e as { name?: string })?.name === "TimeoutError") return "unknown";
  if (NEVER_CONNECTED.test(text)) return "refused";
  const http = /(?:→|->|status)\s*(\d{3})\b/.exec(text)?.[1];
  if (http) { const n = Number(http); return n >= 400 && n < 500 && n !== 408 ? "refused" : "unknown"; }
  return "unknown";
}

export function refusedStart(why: string): RefusedStart { return { why } as RefusedStart; }

/** The refusal in an error, or null when the start's answer is unknown. */
export function refusalOf(e: unknown): RefusedStart | null {
  return answerOfStartError(e) === "refused" ? refusedStart(e instanceof Error ? e.message : String(e ?? "refused")) : null;
}

export const CHECK_PRINTER_NOTE = "Cobblr sent this print and heard nothing back. It may be printing. Look at the printer, then say which: it is printing, or it did not start.";
