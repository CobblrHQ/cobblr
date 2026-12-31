// The box a button opens, hung from that button and kept on the screen.
//
// Written by hand, each of these was an `absolute` box in the button's own
// row. Sizes are rem, so at 200% text a box as wide as its words ran off a
// phone: the page scrolled sideways, or the menu was cut where nobody could
// scroll to it. This is the shape NewItemMenu and FooterActionPopover have,
// once: drawn at the end of the page as a PopoverLayer (which measures itself
// and moves back on screen), a press outside or Escape puts it away, and the
// keyboard goes in and comes back. Mount it while it is open:
//
//   {open && <AnchoredPopover anchor={button} onClose={close} className="…">…</AnchoredPopover>}
//
// What it draws leaves the row it was in, so CSS variables set on a wrapper
// there (an app's theme) do not reach it: the caller passes them in `style`.
import { useEffect, useRef, useState, type HTMLAttributes, type RefObject } from "react";
import { createPortal } from "react-dom";
import { BackdropLayer, PopoverLayer, useCloseOnPageScroll } from "./fixed-layers";
import { useDialogFocus } from "./useDialogFocus";
import { useEscapeToClose } from "./useEscapeToClose";
import { useMenuFocus } from "./useMenuFocus";

export interface AnchoredPopoverProps extends HTMLAttributes<HTMLDivElement> {
  /** What it hangs from: its button, or the thing whose name it shows. */
  anchor: RefObject<HTMLElement | null>;
  onClose: () => void;
  /** The edge it shares with its anchor. Default "left". */
  align?: "left" | "right";
  /** Drawn over the anchor from its top edge, rather than below it. */
  over?: boolean;
  /** What a person does in it. "menu": pick one of its choices, and the arrows
   *  walk them. "dialog": type or tick in it. "look": only read it; it takes
   *  no press and no focus, the page under it stays live, it moves with its
   *  anchor when the page scrolls, and a press anywhere but on its anchor puts
   *  it away. */
  kind?: "menu" | "dialog" | "look";
}

const GAP = 4;

export function AnchoredPopover({ anchor, onClose, align = "left", over = false, kind = "menu", className = "", style, children, ...rest }: AnchoredPopoverProps) {
  const panel = useRef<HTMLDivElement>(null);
  const [rect, setRect] = useState<DOMRect | null>(() => anchor.current?.getBoundingClientRect() ?? null);
  useEscapeToClose(true, panel, onClose);
  useMenuFocus(kind === "menu", panel);
  useDialogFocus(kind === "dialog", panel);
  // Its place was measured once, so a page scrolled under it would leave it
  // behind. Not a box a person types in: a phone's keyboard scrolls the page.
  // Nor a look, which follows its anchor instead: closed by a scroll between
  // two taps, the second tap opened the name it was meant to put away (#9869).
  useCloseOnPageScroll(kind === "menu", onClose);
  // A look has no backdrop to press, and a finger's tap moves neither hover nor
  // focus, so nothing else would put it away. Captured, because a thing on a
  // plan keeps its own press from travelling.
  const latest = useRef(onClose);
  latest.current = onClose;
  useEffect(() => {
    if (kind !== "look") return;
    const onDown = (e: PointerEvent) => {
      if (e.target instanceof Node && anchor.current?.contains(e.target)) return;
      latest.current();
    };
    document.addEventListener("pointerdown", onDown, true);
    return () => document.removeEventListener("pointerdown", onDown, true);
  }, [kind, anchor]);
  useEffect(() => {
    const place = () => setRect(anchor.current?.getBoundingClientRect() ?? null);
    window.addEventListener("resize", place);
    const follows = kind === "look";
    // Captured, so a scroll of the box the anchor sits in counts too.
    if (follows) window.addEventListener("scroll", place, { capture: true, passive: true });
    return () => {
      window.removeEventListener("resize", place);
      if (follows) window.removeEventListener("scroll", place, { capture: true });
    };
  }, [anchor, kind]);
  if (!rect) return null;
  // Kept on the screen whatever its place, a name would stick to the edge
  // after its thing had scrolled away.
  const away = kind === "look" && (rect.bottom < 0 || rect.top > window.innerHeight || rect.right < 0 || rect.left > window.innerWidth);
  const across = align === "right" ? { right: document.documentElement.clientWidth - rect.right } : { left: rect.left };
  return createPortal(
    <>
      {kind !== "look" && (
        <BackdropLayer
          className="z-[60]"
          // A portal's press still bubbles to the row the button sits in, which may open a record.
          onClick={(e) => {
            e.stopPropagation();
            onClose();
          }}
        />
      )}
      <PopoverLayer
        ref={panel}
        role={kind === "look" ? undefined : kind}
        flipAbove={over ? undefined : rect.top}
        style={{ ...style, ...across, top: over ? rect.top : rect.bottom + GAP, ...(away ? { visibility: "hidden" as const } : {}) }}
        className={(kind === "look" ? "pointer-events-none " : "") + "z-[61] " + className}
        {...rest}
      >
        {children}
      </PopoverLayer>
    </>,
    document.body,
  );
}
