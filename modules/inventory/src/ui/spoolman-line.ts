import type { SpoolmanConnection } from "./api";

/** An automatic read this old has not happened when it should have. */
export const STALE_AFTER_MS = 5 * 60_000;

export function agoWords(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 90) return `${s} seconds ago`;
  if (s < 90 * 60) return `${Math.round(s / 60)} minutes ago`;
  if (s < 36 * 3600) return `${Math.round(s / 3600)} hours ago`;
  return `${Math.round(s / 86400)} days ago`;
}

function since(iso: string, now: number): string {
  const at = new Date(iso);
  const time = at.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  return at.toDateString() === new Date(now).toDateString() ? time : `${at.toLocaleDateString([], { month: "short", day: "numeric" })}, ${time}`;
}

/** What the list says about one connection, or nothing where Cobblr counts. */
export function spoolmanLine(c: SpoolmanConnection, now: number, named = false): { text: string; stale: boolean } | null {
  if (c.authority === "cobblr" && !c.auto_read) return null;
  const who = named ? c.label : "Spoolman";
  const r = c.reading ?? {};
  if (r.down_since) {
    return { stale: true, text: `${who} can't be reached since ${since(r.down_since, now)}. These weights may be old.${r.reason ? ` ${r.reason}` : ""}` };
  }
  if (!r.read_at) return { stale: false, text: c.auto_read ? `${who} has not been read yet.` : `${who} has not been read yet. Automatic reading is off.` };
  const age = now - Date.parse(r.read_at);
  const text = `Read from ${who} ${agoWords(age)}`;
  if (!c.auto_read) return { stale: false, text: `${text}. Automatic reading is off.` };
  if (age > STALE_AFTER_MS) return { stale: true, text: `${text}. These weights may be old.` };
  return { stale: false, text };
}
