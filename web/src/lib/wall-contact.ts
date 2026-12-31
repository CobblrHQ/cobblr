// Whether a screen nobody stands at still hears from Cobblr (#10294). An app draws its last answer for as long as it
// likes, so the Player says when that stopped being now, starts the app again once Cobblr is back, and brings the
// page onto a new build at a quiet moment.
import { useEffect, useRef, useState } from "react";
import { readHealthz, type Healthz } from "./healthz";
import { dropStaleBuild } from "./staleBuild";

const EVERY_MS = 30_000;
const SILENT_EVERY_MS = 10_000;
const ANSWER_MS = 15_000;
/** Out of contact this long is said, and the app is started again after it. A shorter gap is its own reads' to retry. */
export const SAY_AFTER_MS = 90_000;
/** A new build is served by the api before the page's own files: this long lets both arrive. */
const SETTLE_BUILD_MS = 5 * 60_000;
/** Somebody has touched the screen this recently: not now. */
const QUIET_MS = 2 * 60_000;
/** However busy the screen says it is, the page is on the new build within this. */
const LATEST_MS = 60 * 60_000;

export interface ContactState {
  /** When Cobblr last answered, once that is long enough ago to say. */
  silentSince: Date | null;
  /** Counts the times contact came back after a silence that was said. */
  returns: number;
}

export interface ContactPorts {
  read: () => Promise<Pick<Healthz, "ok" | "build_sha">>;
  reload: () => void;
  now: () => number;
  touchedAt: () => number;
}

/** One screen's watch, a look at a time: the hook drives it, and a test does. */
export function contactWatch(ports: ContactPorts, tell: (s: ContactState) => void) {
  let lastAnswer = ports.now();
  let build: string | null = null;
  let newBuildAt: number | null = null;
  let state: ContactState = { silentSince: null, returns: 0 };
  const set = (next: ContactState) => { state = next; tell(next); };
  /** Looks once; answers how long to wait before the next look. */
  return async function look(): Promise<number> {
    const health = await ports.read().catch(() => null);
    const now = ports.now();
    if (!health?.ok) {
      if (!state.silentSince && now - lastAnswer >= SAY_AFTER_MS) set({ ...state, silentSince: new Date(lastAnswer) });
      return SILENT_EVERY_MS;
    }
    lastAnswer = now;
    if (state.silentSince) set({ silentSince: null, returns: state.returns + 1 });
    const sha = health.build_sha ?? null;
    if (sha) {
      build ??= sha;
      if (sha === build) newBuildAt = null;
      else newBuildAt ??= now;
    }
    if (newBuildAt !== null) {
      const waited = now - newBuildAt;
      if (waited >= LATEST_MS || (waited >= SETTLE_BUILD_MS && now - ports.touchedAt() >= QUIET_MS)) ports.reload();
    }
    return EVERY_MS;
  };
}

/** Read within a time: a request a sleeping network never answers is no answer. */
async function readWithin(): Promise<Healthz> {
  const gone = new AbortController();
  const timer = setTimeout(() => gone.abort(), ANSWER_MS);
  try {
    return await readHealthz(gone.signal);
  } finally {
    clearTimeout(timer);
  }
}

export function useWallContact(on: boolean): ContactState & { touched: () => void } {
  const [state, setState] = useState<ContactState>({ silentSince: null, returns: 0 });
  const touchedAt = useRef(Date.now());
  const touched = useRef(() => { touchedAt.current = Date.now(); });
  useEffect(() => {
    if (!on) return;
    // Held from here: the watch's timer can fire once the page has gone.
    const w = window;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let stopped = false;
    let looking = false;
    const look = contactWatch({
      read: readWithin,
      reload: () => { void dropStaleBuild().finally(() => { if (!stopped) w.location?.reload(); }); },
      now: Date.now,
      touchedAt: () => touchedAt.current,
    }, setState);
    const run = async () => {
      if (stopped || looking) return;
      looking = true;
      clearTimeout(timer);
      const wait = await look();
      looking = false;
      if (!stopped) timer = setTimeout(() => void run(), wait);
    };
    const now = () => void run();
    const mark = touched.current;
    void run();
    w.addEventListener("online", now);
    document.addEventListener("visibilitychange", now);
    w.addEventListener("pointerdown", mark);
    w.addEventListener("keydown", mark);
    return () => {
      stopped = true;
      clearTimeout(timer);
      w.removeEventListener("online", now);
      document.removeEventListener("visibilitychange", now);
      w.removeEventListener("pointerdown", mark);
      w.removeEventListener("keydown", mark);
    };
  }, [on]);
  return { ...state, touched: touched.current };
}
