import type { NotifyAccountParams } from "./notifications.js";

export function dateReceiptNotice(notice: NotifyAccountParams, receivedAt: Date | undefined, timeZone: string, now = new Date()): NotifyAccountParams {
  const late = !receivedAt || now.getTime() - receivedAt.getTime() > 5 * 60_000;
  const when = receivedAt ? "Mailbox received it at " + receivedAt.toLocaleString("en-GB", { timeZone }) : "Mailbox arrival time is unknown";
  return { ...notice, observation: { kind: late ? "late" : "live", urgency: "ordinary" },
    message: notice.message + " " + when + (late ? "; found late at " : "; read at ") + now.toLocaleString("en-GB", { timeZone }) + "." };
}
