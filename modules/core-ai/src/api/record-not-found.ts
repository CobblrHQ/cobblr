// What the chat says when the record a change names is not among the search's
// answers. A search that failed, or ran out of time on that kind, has not
// found nothing, so it never says there is none (#10250).
import { withArticle } from "@cobblr/platform-contract/plural";

export function recordNotFoundSaid(kind: string, query: string, searched: { status: number; body: Record<string, unknown> }): string {
  const { kinds_failed: missed } = searched.body;
  if (searched.status >= 400 || (Array.isArray(missed) && missed.length > 0)) {
    return `I couldn't finish looking for "${query}" just now, so it may still be there. Ask me again in a moment.`;
  }
  return `I couldn't find ${withArticle(kind)} matching "${query}".`;
}
