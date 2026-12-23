// One card, one answer (#10008). A question an assistant leaves for its person
// (delete this, start this print, change this setting) shows in the app, in a
// push and on Discord, and may have been asked more than once. Whichever copy
// is answered, every other copy of the same question closes with the same
// outcome, and a press on an old copy is refused with what was decided: never
// "already answered" alone, never a button that still looks live.

/** "3 minutes ago", "2 hours ago", "yesterday": when something was decided,
 *  in words a person reads on a card. */
export function agoWords(at: Date | string | null | undefined, now: Date = new Date()): string {
  if (!at) return "";
  const ms = now.getTime() - new Date(at).getTime();
  if (!Number.isFinite(ms) || ms < 0) return "";
  const m = Math.round(ms / 60_000);
  if (m < 1) return "just now";
  if (m < 60) return `${m} minute${m === 1 ? "" : "s"} ago`;
  const h = Math.round(m / 60);
  if (h < 36) return `${h} hour${h === 1 ? "" : "s"} ago`;
  const d = Math.round(h / 24);
  return `${d} days ago`;
}

/** What a refused press says: the decision in its own words, then when. */
export function alreadyDecided(decision: string, at: Date | string | null | undefined, now: Date = new Date()): string {
  const ago = agoWords(at, now);
  const base = decision.trim().replace(/\s+$/, "");
  const stop = /[.!?]$/.test(base) ? base : `${base}.`;
  return ago ? `Already decided: ${stop} (${ago})` : `Already decided: ${stop}`;
}
