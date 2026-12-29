// The token a scan was filed through is kept on the row for the take-back
// (intake-of.ts). It names one person's connection, so no answer carries it.

/** The same answer without `filed_by.token`, at any depth. */
export function hideFiledToken(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(hideFiledToken);
  if (!value || typeof value !== "object" || Object.getPrototypeOf(value) !== Object.prototype) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, v]) => {
      if (key === "filed_by" && v && typeof v === "object") {
        const { token: _token, ...filed } = v as Record<string, unknown>;
        return [key, filed];
      }
      return [key, hideFiledToken(v)];
    }),
  );
}
