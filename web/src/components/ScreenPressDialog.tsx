// The question before a press on a wall screen (#10302). The Player draws it
// outside the app's sandbox from the server's own words: which machine, and
// what will happen. The app can neither draw it, answer it nor hear its key.
//
// Yes does nothing for the first moment. An app that knows a question is
// coming could have someone tapping where the button will land.
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Modal } from "@cobblr/platform-web";
import { SCREEN_CONFIRMATION_MS, type ScreenConfirmation } from "@cobblr/platform-contract/app-screen";

const YES_AFTER_MS = 700;

interface Asked {
  confirm: ScreenConfirmation;
  answer: (yes: boolean) => void;
}

/** `ask` opens the dialog and resolves true on Yes. One question at a time:
 *  a second one while the first stands resolves null, so an app cannot stack
 *  them until somebody taps through. */
export function useScreenQuestion(): { ask: (confirm: ScreenConfirmation) => Promise<boolean | null>; dialog: ReactNode } {
  const [asked, setAsked] = useState<Asked | null>(null);
  const open = useRef(false);
  const ask = useCallback((confirm: ScreenConfirmation) => {
    if (open.current) return Promise.resolve(null);
    open.current = true;
    return new Promise<boolean>((resolve) => {
      setAsked({
        confirm,
        answer: (yes) => {
          if (!open.current) return;
          open.current = false;
          setAsked(null);
          resolve(yes);
        },
      });
    });
  }, []);
  return { ask, dialog: asked ? <ScreenPressDialog key={asked.confirm.key} {...asked} /> : null };
}

function ScreenPressDialog({ confirm, answer }: Asked) {
  const [ready, setReady] = useState(false);
  useEffect(() => {
    const soon = setTimeout(() => setReady(true), YES_AFTER_MS);
    // Past this the server refuses the key anyway; the wall goes back to the app.
    const over = setTimeout(() => answer(false), SCREEN_CONFIRMATION_MS);
    return () => {
      clearTimeout(soon);
      clearTimeout(over);
    };
  }, [answer]);
  const button = "min-h-14 flex-1 rounded-lg px-5 py-3 text-lg font-medium";
  return (
    <Modal open onClose={() => answer(false)} title={confirm.machine} subtitle={confirm.action} dismissOnBackdrop={false}>
      <div data-testid="screen-press" className="space-y-5">
        <ul className="space-y-2 text-lg">
          {confirm.says.map((line) => <li key={line}>{line}</li>)}
        </ul>
        <div className="flex flex-wrap gap-3">
          <button type="button" className={`${button} border border-line dark:border-slate-600`} onClick={() => answer(false)}>No, go back</button>
          <button type="button" disabled={!ready} className={`${button} bg-cobble-600 text-white disabled:opacity-40`} onClick={() => answer(true)}>Yes, do it</button>
        </div>
      </div>
    </Modal>
  );
}
