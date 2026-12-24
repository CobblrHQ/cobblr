// Which states a machines list shows. The count on the button is the boxes the
// menu shows unticked: a state hidden earlier that no machine is in now has no
// box, and "2 hidden" stood over one.
import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { BackdropLayer, HEADER_CONTROL, PopoverLayer, useEscapeToClose } from "@cobblr/platform-web";

export interface StatesMenuProps {
  /** Every state something in the list is in, in the order to show them. */
  states: string[];
  /** How many are in each. */
  countOf: (state: string) => number;
  /** The remembered choice; it may name a state nothing is in now. */
  hidden: ReadonlySet<string>;
  onChange: (hidden: Set<string>) => void;
  title: string;
}

export function StatesMenu({ states, countOf, hidden, onChange, title }: StatesMenuProps) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const [anchor, setAnchor] = useState<DOMRect | null>(null);
  const close = useCallback(() => setOpen(false), []);
  useEscapeToClose(open, panel, close);
  useLayoutEffect(() => {
    if (open) setAnchor(trigger.current?.getBoundingClientRect() ?? null);
  }, [open]);
  const unticked = states.filter((s) => hidden.has(s)).length;
  const toggle = (state: string) => {
    const next = new Set(hidden);
    if (!next.delete(state)) next.add(state);
    onChange(next);
  };
  return (
    <>
      <button
        ref={trigger}
        type="button"
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
        className={
          `${HEADER_CONTROL} text-[10px] uppercase tracking-widest px-2.5 rounded-md border transition ` +
          (unticked ? "border-accent text-accent bg-accent/5" : "border-line dark:border-slate-600 text-muted hover:text-accent hover:border-accent")
        }
        title={title}
      >
        {unticked ? `states · ${unticked} hidden` : "states"}
      </button>
      {open &&
        anchor &&
        createPortal(
          <>
            <BackdropLayer className="z-[60]" onClick={close} />
            <PopoverLayer
              ref={panel}
              role="dialog"
              aria-label="Show states"
              style={{ top: anchor.bottom + 4, left: anchor.left }}
              className="z-[61] min-w-44 max-h-72 overflow-y-auto rounded-lg border border-line dark:border-slate-700 bg-surface dark:bg-slate-900 shadow-lg p-2 space-y-0.5"
            >
              <div className="flex items-center justify-between gap-3 text-[10px] uppercase tracking-widest text-faint px-1 mb-1">
                <span>show states</span>
                {unticked > 0 && (
                  <button type="button" onClick={() => onChange(new Set())} className="text-accent hover:underline normal-case tracking-normal">
                    reset
                  </button>
                )}
              </div>
              {states.map((s) => (
                <label key={s} className="flex items-center gap-2 px-1 py-0.5 text-xs cursor-pointer rounded hover:bg-subtle dark:hover:bg-slate-800">
                  <input type="checkbox" checked={!hidden.has(s)} onChange={() => toggle(s)} />
                  <span className="text-content dark:text-mortar-100 capitalize">{s}</span>
                  <span className="ml-auto text-faint">{countOf(s)}</span>
                </label>
              ))}
            </PopoverLayer>
          </>,
          document.body,
        )}
    </>
  );
}
