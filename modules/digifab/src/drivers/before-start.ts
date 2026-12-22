// Errors from a step that comes before a start command (the file upload). No start was sent behind them, so whatever they say
// they are a refusal; without this a 120 s upload that timed out read as "the start went unanswered". No imports: safe anywhere.
const beforeTheStart = new WeakSet<object>();

export function beforeStartCommand<T>(e: T): T {
  if (typeof e === "object" && e !== null) beforeTheStart.add(e);
  return e;
}

export function hasNoStartBehindIt(e: unknown): boolean {
  return typeof e === "object" && e !== null && beforeTheStart.has(e);
}
