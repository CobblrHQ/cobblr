// Work through a list of workspaces until a time budget runs out, and hand back
// what was not reached. Nothing before the server listens may loop over every
// workspace without this: at 10,000 workspaces an unbounded loop is the deploy
// failing its roll limit, or the site down (DATA-23, #8921).

/** Runs `work` on each item, `atOnce` at a time, while `now() - startedAt` is
 *  under `budgetMs`; the rest is returned, in order, unworked. The first item
 *  always runs when the budget is positive. Pure apart from `work`. */
export async function withinBudget<T>(
  items: readonly T[],
  budgetMs: number,
  work: (item: T) => Promise<void>,
  now: () => number = Date.now,
  atOnce = 1,
): Promise<{ done: number; left: T[] }> {
  const start = now();
  let taken = 0;
  const worker = async () => {
    while (taken < items.length && now() - start < budgetMs) await work(items[taken++]!);
  };
  await Promise.all(Array.from({ length: Math.min(atOnce, items.length) }, worker));
  return { done: taken, left: items.slice(taken) };
}
