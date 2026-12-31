// Where a value found on the web came from, said under the field it fills:
// "From bevmo.com. Check the label: other sites say 14.5 %." One line for the
// inbox card and the filed record, so a page's word is never read as the
// label's (web-fact.ts).

import { safeHref } from "@cobblr/platform-contract/safe-href";
import type { FieldProvenance } from "@cobblr/platform-contract/acquisition-source";
import { webFactDoubt, webFactOf } from "@cobblr/platform-contract/web-fact";

/** The site as a link, and what the other sites say. Draws nothing for a value
 *  that did not come from the web. */
export function WebFactSourceWords({ stamp, unit, lead = "From" }: { stamp: FieldProvenance | null | undefined; unit?: string | null; lead?: string }) {
  const source = webFactOf(stamp);
  if (!source) return null;
  const doubt = webFactDoubt(source, unit);
  return (
    <>
      {lead}{" "}
      <a href={safeHref(source.url)} target="_blank" rel="noopener noreferrer" className="text-accent hover:underline" title={source.words} onClick={(e) => e.stopPropagation()}>
        {source.host}
      </a>
      .{doubt && <> {doubt}</>}
    </>
  );
}

/** The line under a record's field. */
export function WebFactLine({ stamp, unit }: { stamp: FieldProvenance | null | undefined; unit?: string | null }) {
  if (!webFactOf(stamp)) return null;
  return (
    <p className="text-[11px] text-muted dark:text-slate-400 leading-snug" data-testid="web-fact">
      <WebFactSourceWords stamp={stamp} unit={unit} />
    </p>
  );
}
