/** What an import did with a file's rows, in the words every import says it:
 *  "3 new, 2 changed, 40 unchanged". Zeroes are said, so "0 changed" answers
 *  whether anything was. */
export function importCounts(r: { created?: number; updated?: number; unchanged?: number }): string {
  const n = (v: number | undefined) => (v ?? 0).toLocaleString();
  return `${n(r.created)} new, ${n(r.updated)} changed, ${n(r.unchanged)} unchanged`;
}
