// An app alone on a screen (#10294): a tablet on a wall, a TV over a bench. Nothing of Cobblr's is drawn but the way
// out, which shows itself for the first seconds, and one line when Cobblr has not answered for a while.
import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { OverlayLayer, productName, useEscapeToClose, useLater } from "@cobblr/platform-web";
import type { AppTheme } from "../lib/api";
import { fontFaceCss, themeWrapperStyle } from "../lib/appTheme";
import { keepStationScreenAwake } from "../lib/screen-awake";

const HINT_MS = 6_000;
const HOLD_MS = 700;
/** A lock the device took back is asked for again this often. */
const AWAKE_EVERY_MS = 60_000;

/** What a block inside it needs: a touch lands in the block's own frame, out of the page's hearing. */
export interface WallHandles {
  touched: () => void;
}

const lineStyle: CSSProperties = { background: "rgb(15 23 42 / 0.88)", color: "#f8fafc" };

export function AppFullDisplay({ name, theme, silentSince, onLeave, children }: {
  name: string;
  theme: AppTheme | null;
  silentSince: Date | null;
  onLeave: () => void;
  children: ReactNode;
}) {
  const later = useLater();
  const [hint, setHint] = useState(true);
  const held = useRef(false);
  const layer = useRef<HTMLDivElement | null>(null);
  const leave = useRef(onLeave);
  leave.current = onLeave;
  useEscapeToClose(true, layer, onLeave);
  const canStayAwake = "wakeLock" in navigator;

  const showHint = () => {
    setHint(true);
    later.after("hint", HINT_MS, () => setHint(false));
  };
  useEffect(() => { later.after("hint", HINT_MS, () => setHint(false)); }, [later]);
  useEffect(() => keepStationScreenAwake(document, navigator.wakeLock, AWAKE_EVERY_MS), []);

  const ff = fontFaceCss(theme);
  return createPortal(
    <OverlayLayer
      ref={layer}
      role="region"
      aria-label={name}
      data-testid="app-full-display"
      className={"flex flex-col overflow-hidden" + (theme ? "" : " bg-surface dark:bg-slate-900 text-content dark:text-mortar-100")}
      style={{
        ...themeWrapperStyle(theme),
        paddingTop: "var(--safe-top)",
        paddingBottom: "var(--inset-bottom)",
        paddingLeft: "var(--inset-left)",
        paddingRight: "var(--inset-right)",
      }}
    >
      {ff && <style>{ff}</style>}
      <div className="min-h-0 flex-1 flex flex-col">{children}</div>
      <button
        type="button"
        aria-label="Leave full screen"
        title="Leave full screen: press and hold"
        data-testid="app-leave-full"
        className="absolute z-10 h-11 w-11 touch-none select-none rounded-br-xl bg-transparent focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-[-2px]"
        style={{ top: "var(--safe-top)", left: "var(--inset-left)", WebkitTouchCallout: "none" }}
        onContextMenu={(e) => e.preventDefault()}
        onPointerDown={() => {
          held.current = true;
          later.after("hold", HOLD_MS, () => { if (held.current) leave.current(); });
        }}
        onPointerUp={() => { held.current = false; }}
        onPointerCancel={() => { held.current = false; }}
        onPointerLeave={() => { held.current = false; }}
        onClick={(e) => {
          // A keyboard or a screen reader presses it whole; a finger that only brushed the corner is told how.
          if (e.detail === 0) leave.current();
          else showHint();
        }}
      />
      {hint && (
        <div role="status" data-testid="app-full-hint" className="pointer-events-none absolute left-14 z-10 max-w-[80%] rounded-lg px-3 py-2 text-sm" style={{ ...lineStyle, top: "calc(var(--safe-top) + 0.5rem)" }}>
          Press and hold this corner, or press Escape, to leave full screen.
          {!canStayAwake && " This browser can't keep the screen on: set the device itself to stay awake."}
        </div>
      )}
      {silentSince && (
        <div role="alert" data-testid="app-no-contact" className="pointer-events-none shrink-0 px-3 py-2 text-center text-sm font-medium" style={{ background: "#b45309", color: "#ffffff" }}>
          No contact with {productName()} since {sinceWords(silentSince)}. What is shown may be old.
        </div>
      )}
    </OverlayLayer>,
    document.body,
  );
}

function sinceWords(at: Date): string {
  const time = at.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  return at.toDateString() === new Date().toDateString() ? time : `${at.toLocaleDateString([], { weekday: "long" })} ${time}`;
}
