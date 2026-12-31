// Something an app needs before it can start, asked again until Cobblr answers (#10294): a screen that was switched
// on before the server, or during a deploy, starts by itself.
import { ApiError } from "./api";

/** No answer, or one that says "not now": worth asking again. A refusal is not. */
export function passes(e: unknown): boolean {
  return e instanceof ApiError && (e.status === 0 || e.status === 429 || e.status >= 500) && e.code !== "session_changed";
}

export function keepTrying<T>(ask: () => Promise<T>, opts: { everyMs?: number; onWait?: () => void } = {}): { answer: Promise<T>; stop: () => void } {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  const answer = new Promise<T>((resolve, reject) => {
    const go = () => {
      Promise.resolve().then(ask).then(resolve, (e: unknown) => {
        if (stopped) return;
        if (!passes(e)) return reject(e);
        opts.onWait?.();
        timer = setTimeout(go, opts.everyMs ?? 10_000);
      });
    };
    go();
  });
  return { answer, stop: () => { stopped = true; clearTimeout(timer); } };
}
