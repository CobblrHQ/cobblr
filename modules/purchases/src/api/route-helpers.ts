/**
 * A pg `date` column comes back as a plain "YYYY-MM-DD" string: every client
 * is born with DAYS_STAY_DAYS (api/src/db/client-error-guard.ts), so no zone
 * can move it. This reads that string as it is; the Date branch is only for a
 * value that was already made into a Date (a timestamp column, a test double),
 * read by local getters like the rest of the day helpers.
 */
export function localDayOf(v: unknown): string | null {
  if (!v) return null;
  if (v instanceof Date) {
    const pad = (n: number) => String(n).padStart(2, "0");
    return `${v.getFullYear()}-${pad(v.getMonth() + 1)}-${pad(v.getDate())}`;
  }
  const s = String(v);
  return /^\d{4}-\d{2}-\d{2}/.test(s) ? s.slice(0, 10) : null;
}
