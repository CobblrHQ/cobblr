/** What the near-words pass came back with, kind by kind. */
export interface NearPass<T> {
  /** Each kind that answered inside the budget. One that failed twice is here too, marked `failed`. */
  answered: Map<string, T>;
  /** Kinds the budget ended on: not started, or still reading. Never "found nothing". */
  unfinished: string[];
}

/** Run the near-words pass inside a time budget, keep what each kind answered,
 *  and stop when the budget ends. The pass used to be raced against a timer and
 *  left running: the answer went out at 3 s while the fan-out kept starting the
 *  remaining kinds' queries on the workspace's connection share, and the next
 *  keystroke's search queued behind them (PERF-03). So past the budget no kind
 *  is started. It then threw away the whole pass when one kind was slow: the
 *  bolt was already found, and the person was told there was nothing (#10250).
 *  So every answer is kept as it comes, and the kinds that did not get to
 *  answer are named. A kind that fails is asked once more, inside the budget. */
export async function nearWithinBudget<T extends { failed: boolean }>(
  kinds: readonly string[],
  fanOut: (kinds: readonly string[], each: (kind: string) => Promise<void>) => Promise<unknown>,
  askKind: (kind: string) => Promise<T>,
  budgetMs: number,
): Promise<NearPass<T>> {
  let open = true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const answered = new Map<string, T>();
  const each = async (kind: string): Promise<void> => {
    for (let tries = 0; tries < 2 && open; tries++) {
      const answer = await askKind(kind);
      // Too late: the search has already answered from what it had.
      if (!open) return;
      answered.set(kind, answer);
      if (!answer.failed) return;
    }
  };
  const expired = new Promise<void>((done) => {
    timer = setTimeout(() => {
      open = false;
      done();
    }, budgetMs);
    timer.unref?.();
  });
  try {
    await Promise.race([fanOut(kinds, each), expired]);
  } finally {
    open = false;
    clearTimeout(timer);
  }
  return { answered, unfinished: kinds.filter((kind) => !answered.has(kind)) };
}
