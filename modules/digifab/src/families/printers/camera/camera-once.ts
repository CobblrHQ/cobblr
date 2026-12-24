// A printer's camera answers one asker at a time (a Bambu P1 or A1 serves a single client on its picture port, and a second
// connection drops the first). The feed, a print-update rule and the app's own live view all ask for a picture, so they
// share one grab per printer: a caller that arrives while one is under way takes its result instead of opening a second
// connection, and a grab that fails is tried once more after a pause, since the printer may only just have let go of the last. A second failure
// by error reaches the caller as the error, one that merely found no picture as null.
const inFlight = new Map<string, Promise<Buffer | null>>();
export const CAMERA_RETRY_MS = 1500;

export function oneGrabAtATime(key: string, grab: () => Promise<Buffer | null>, retryMs = CAMERA_RETRY_MS): Promise<Buffer | null> {
  const running = inFlight.get(key);
  if (running) return running;
  const p = (async () => {
    const first = await grab().catch(() => null);
    if (first && first.length) return first;
    await new Promise((r) => setTimeout(r, retryMs));
    return grab();
  })().finally(() => { inFlight.delete(key); });
  inFlight.set(key, p);
  return p;
}
