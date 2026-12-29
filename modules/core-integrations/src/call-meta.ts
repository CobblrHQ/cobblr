const SHOWN = ["connection_id", "attempt", "gave_up", "needs_look", "retry_at", "resent_at"] as const;

/** What a call's list shows of its request_meta: which connection and
 *  how it went, never the arguments or the rendered message it was given. */
export function shownCallMeta(meta: unknown): Record<string, unknown> | null {
  if (!meta || typeof meta !== "object") return null;
  const m = meta as Record<string, unknown>;
  return Object.fromEntries(SHOWN.filter((k) => k in m).map((k) => [k, m[k]]));
}
