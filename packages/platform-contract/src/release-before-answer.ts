// A claim a request took is put back before its failed answer goes out (#9759).
//
// A filing claims its scan row (status resolved) and must put it back when
// the filing then refuses. That release ran in res.once("finish"), which
// fires after the answer has gone out, so a page refetching on the 409 (or a
// test reading at once) saw the row resolved: the book had vanished from the
// inbox though nothing was filed. Here the failed answer waits for the
// release; a client that went away still gets its row put back.

/** The parts of a response this needs (an Express Response has them). */
export interface AnswerLike {
  statusCode: number;
  end: (...args: never[]) => unknown;
  once(event: "close", listener: () => void): unknown;
}

/** Hold back a failed answer (status 400 or above) until `release` has run,
 *  once. A success answers at once and releases nothing. */
export function releaseBeforeAFailedAnswer(res: AnswerLike, release: () => Promise<unknown>): void {
  const end = res.end.bind(res) as (...args: unknown[]) => unknown;
  let ran: Promise<unknown> | null = null;
  const runOnce = (): Promise<unknown> => (ran ??= release().catch(() => undefined));
  (res as unknown as { end: (...args: unknown[]) => unknown }).end = (...args: unknown[]) => {
    if (res.statusCode < 400) return end(...args);
    void runOnce().finally(() => end(...args));
    return res;
  };
  res.once("close", () => {
    if (res.statusCode >= 400) void runOnce();
  });
}
