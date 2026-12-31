// "19 good of 20 ordered; this invoice bills 20." An invoice for more pieces
// than came out good is not issued until somebody says which of the two to
// bill. The route's error and the action's answer carry the same lines, and
// the ones the person saw go back beside their choice. No imports, so a page
// can read it too.

export const SHORT_COUNT = "short_count";
export type ShortChoice = "bill_made" | "bill_ordered";
// A type, not an interface: it goes back to the server through a body that lets other keys pass.
export type ShortLine = { line_id: string; description: string; made: number; ordered: number };

/** The lines a refusal asks about, from an action's answer or a route's error body. */
export function shortLinesOf(refusal: unknown): ShortLine[] | null {
  const r = refusal as { code?: unknown; details?: { lines?: unknown } | null } | null;
  return r?.code === SHORT_COUNT && Array.isArray(r.details?.lines) ? (r.details.lines as ShortLine[]) : null;
}

export function shortSentence(lines: readonly ShortLine[]): string {
  return `${lines.map((l) => `${l.description}: ${l.made} good of ${l.ordered} ordered`).join("; ")}; this invoice bills ${lines.map((l) => l.ordered).join(" and ")}.`;
}

/** Are these the counts the person was shown? */
export function sameShortLines(now: readonly ShortLine[], seen: ReadonlyArray<Pick<ShortLine, "line_id" | "made" | "ordered">> | undefined): boolean {
  return !!seen && seen.length === now.length && now.every((l) => seen.some((s) => s.line_id === l.line_id && s.made === l.made && s.ordered === l.ordered));
}

/** What was decided, in words for the order's history and its page. */
export function shortChoiceWords(choice: ShortChoice, lines: readonly ShortLine[]): string {
  return lines.map((l) => (choice === "bill_made"
    ? `${l.description}: billed ${l.made} of ${l.ordered}, ${tidy(l.ordered - l.made)} still open`
    : `${l.description}: billed ${l.ordered} with ${l.made} made`)).join("; ");
}
const tidy = (n: number) => Math.round(n * 1e6) / 1e6;
