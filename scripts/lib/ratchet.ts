// A ratchet (a baseline of findings that predate a rule) fails only when it
// grows (#9806).
//
// Every one of these lints used to refuse a count that went DOWN as well as
// one that went up, so the baseline matched the tree exactly. Alone, that is
// a tidy rule. Two changes in one merge set break it: one fixes a finding,
// the other adds or rewrites the baseline, and together the baseline names
// more than the tree holds, though each change was green alone. Set 589 went
// red that way (a page whose three raw error texts one PR fixed, while
// another PR's new baseline still counted them). A count that went down is
// not a finding a person meets; it is a baseline a little out of date. So a
// shrink says "lower it" and passes, and the next change to that lint, or a
// tidy pass, lowers it. Only a count above its baseline is a failure.

/** The baseline a lint reads: its own file, or RATCHET_BASELINE when a test
 *  hands it one, so the test never edits the repository's copy. */
export function baselinePath(path: string): string {
  return process.env.RATCHET_BASELINE || path;
}

/** Says what the baseline still names that the tree no longer holds, and
 *  never fails: a shrink is a baseline to lower, not a finding. */
export function sayShrunk(lint: string, baseline: string, gone: string[]): void {
  if (!gone.length) return;
  console.log(`lint:${lint}: ${baseline} can shrink, lower it (${gone.length} entr${gone.length === 1 ? "y" : "ies"} the tree no longer needs; the next change to this lint or a tidy pass removes ${gone.length === 1 ? "it" : "them"}):`);
  for (const g of gone.slice(0, 20)) console.log(`  ${g.slice(0, 140)}`);
  if (gone.length > 20) console.log(`  and ${gone.length - 20} more`);
}
