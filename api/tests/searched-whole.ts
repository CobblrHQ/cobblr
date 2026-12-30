// A workspace search, read until it reached every kind. A search that found
// nothing by the words as typed asks again by near words inside a budget, and
// on a loaded server names in kinds_unfinished the kinds it did not get to
// (#10250). A test of WHAT a search finds waits for that to be empty; a kind
// that failed outright is not waited for, so a broken one is still red.
import { worn } from "../../scripts/lib/load-factor.mjs";
import { eventually } from "./eventually.js";
import { http, org, type TestSession } from "./helpers.js";

/** How long to wait for a search that reached every kind, before the load is worn on. */
export const SEARCHED_WHOLE_MS = 30_000;

export function searchedWhole<T extends object>(s: TestSession, query: string): Promise<T & { kinds_unfinished?: string[] }> {
  return eventually(
    () => http<T & { kinds_unfinished?: string[] }>(s, org(s, `/modules/core-search/search?${query}`)),
    (answer) => !answer.kinds_unfinished?.length,
    worn(SEARCHED_WHOLE_MS),
  );
}
