// What the printer said back to a command sent over the cloud broker. A command
// is done when the printer answers it, refused when the answer or its HMS says
// so, and otherwise unknown.
import type { CommandResult } from "../../../drivers/types.js";
import { LOCK_REFUSAL } from "./bambu-report.js";
import type { BambuTransport } from "./bambu-start-from-card.js";

export const WAITS = { answer: 4000, report: 3000, start: 12_000 };

export async function waitFor(ms: number, done: () => boolean): Promise<boolean> {
  for (const end = Date.now() + ms; !done(); await new Promise((r) => setTimeout(r, 50))) if (Date.now() >= end) return false;
  return true;
}

export const UNANSWERED = "The printer did not answer, so this may or may not have been done. Look at the printer.";

/** Publish one command and wait for the printer's answer to it. `guarded`: the
 *  lock can refuse it (everything but the light). */
export async function sendAndHear(t: BambuTransport, to: { connId: string; serial: string }, payload: Record<string, unknown>, opts: { guarded: boolean }): Promise<CommandResult> {
  const body = Object.values(payload)[0] as { command: string; sequence_id: string };
  const lockedNow = () => opts.guarded && t.live(to.connId, to.serial)?.locked === true;
  const lockedBefore = lockedNow();
  const answer = t.expect(to.connId, to.serial, body.command, body.sequence_id);
  if (!t.publish(to.connId, to.serial, payload)) return { ok: false, noAnswer: false, detail: "No live cloud stream for this printer. Nothing was sent." };
  await waitFor((t.waits ?? WAITS).answer, () => !!answer() || (!lockedBefore && lockedNow()));
  const reply = answer();
  if (reply) {
    if (reply.result.toLowerCase() === "success") return { ok: true, ref: body.sequence_id };
    return { ok: false, noAnswer: false, detail: /verif/i.test(reply.reason) ? LOCK_REFUSAL : `The printer refused this: ${reply.reason || reply.result}.` };
  }
  if (lockedNow()) return { ok: false, noAnswer: false, detail: LOCK_REFUSAL };
  return { ok: false, noAnswer: true, detail: UNANSWERED };
}
