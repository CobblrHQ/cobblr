// Keep a wall screen or a tablet from going to sleep while its page is open.
// The browser's own lock does it, where there is one: it needs a secure
// address, and a device may refuse it or take it back (low battery, a page
// that was hidden). There is no second way that works on every device, so the
// answer says whether the lock is held, and a screen that is not held says
// what to change on the device instead of going dark one night.
import { useEffect, useState } from "react";

const AGAIN_MS = 60_000;

/** True while the lock is held, false once it was refused or is missing,
 *  null until the device has answered. */
export function useStayAwake(): boolean | null {
  const [held, setHeld] = useState<boolean | null>(null);
  useEffect(() => {
    let stopped = false;
    let lock: WakeLockSentinel | null = null;
    let asking = false;
    const acquire = async () => {
      if (stopped || lock || asking || document.visibilityState !== "visible") return;
      if (!navigator.wakeLock) return setHeld(false);
      asking = true;
      try {
        const next = await navigator.wakeLock.request("screen");
        if (stopped) return void (await next.release());
        lock = next;
        setHeld(true);
        next.addEventListener?.("release", () => {
          if (lock !== next) return;
          lock = null;
          if (stopped) return;
          setHeld(false);
          void acquire();
        });
      } catch {
        // The device can refuse (battery saver); it is asked again each minute.
        if (!stopped) setHeld(false);
      } finally {
        asking = false;
      }
    };
    const seen = () => void acquire();
    void acquire();
    document.addEventListener("visibilitychange", seen);
    const again = window.setInterval(seen, AGAIN_MS);
    return () => {
      stopped = true;
      document.removeEventListener("visibilitychange", seen);
      window.clearInterval(again);
      const was = lock;
      lock = null;
      void was?.release();
    };
  }, []);
  return held;
}
