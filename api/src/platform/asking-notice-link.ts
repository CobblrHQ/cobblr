// A notification that asks a question must open the place that answers it
// (#9995). "Delete it?" arrived on a phone with no link, so the tap fell back
// to the dashboard and the person had to hunt for the card. The type already
// makes every notification say where it goes or why it goes nowhere; a notice
// that carries buttons has a question, and "nowhere" is never true of it.

/** Where a question with no page of its own opens: the inbox that holds its card. */
import { NOTIFICATION_INBOX_PATH } from "@cobblr/platform-contract";
import { devMode } from "./dev-mode.js";
export const INBOX_PATH = NOTIFICATION_INBOX_PATH;

export interface AskingNotice {
  eventType: string;
  actions?: readonly unknown[] | null;
  link_url?: string | null;
}

/** What is wrong with this notice, or null. Pure. */
export function askingNoticeProblem(p: AskingNotice): string | null {
  if (!p.actions || p.actions.length === 0) return null;
  if (typeof p.link_url === "string" && p.link_url.startsWith("/")) return null;
  return `${p.eventType} carries buttons but no link: a tap on it would open the dashboard, not the question. Give it link_url (the card's own page, or ${INBOX_PATH}).`;
}

/** The link a question falls back to in a running deployment, after the
 *  problem has been logged: a notice that asks must still be sent. */
export function linkForAskingNotice(p: AskingNotice): string | null {
  const problem = askingNoticeProblem(p);
  if (!problem) return null;
  if (devMode() || process.env.NODE_ENV === "test") throw new Error(problem);
  console.warn(`[notifications] ${problem}`);
  return INBOX_PATH;
}
