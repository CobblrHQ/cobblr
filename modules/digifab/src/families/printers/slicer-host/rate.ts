// How often one person's slicer may ask. A printer chosen in Cura is polled
// about once a second, so reads are generous; uploads are not.
const LIMITS = { read: 600, upload: 20 } as const;
const WINDOW_MS = 60_000;
const seen = new Map<string, number[]>();

/** 0 when it may go on; otherwise the seconds to wait. */
export function slicerRate(key: string, what: keyof typeof LIMITS, now: number = Date.now()): number {
  const k = `${what}:${key}`;
  const recent = (seen.get(k) ?? []).filter((t) => now - t < WINDOW_MS);
  if (recent.length >= LIMITS[what]) {
    seen.set(k, recent);
    return Math.max(1, Math.ceil((recent[0]! + WINDOW_MS - now) / 1000));
  }
  recent.push(now);
  seen.set(k, recent);
  return 0;
}
