/** Run the near-words pass inside a time budget, and stop it when the budget
 *  ends. The pass used to be raced against a timer and left running: the answer
 *  went out as "nothing found" at 3 s while the fan-out kept starting the
 *  remaining kinds' queries on the workspace's connection share, and the next
 *  keystroke's search queued behind them (PERF-03). `ask` is handed `wanted`:
 *  it starts no further kind once that reads false. Null when the budget ended
 *  first. */
export async function nearWithinBudget<T>(ask: (wanted: () => boolean) => Promise<T>, budgetMs: number): Promise<T | null> {
  let open = true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<null>((done) => {
    timer = setTimeout(() => {
      open = false;
      done(null);
    }, budgetMs);
    timer.unref?.();
  });
  try {
    return await Promise.race([ask(() => open), expired]);
  } finally {
    open = false;
    clearTimeout(timer);
  }
}
