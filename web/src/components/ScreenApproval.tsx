// "Approve this screen": the code and QR a screen nobody signs in on shows,
// and the poll that waits for its approval. A scan station (#4640) and an
// app's wall screen (#10295) are paired by this one view.
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import QRCode from "qrcode";
import { Code, errorSentence } from "@cobblr/platform-web";

export interface ScreenAsk {
  request_id: string;
  poll_key: string;
  code: string;
}

export function ScreenApproval({ ask: askFor, poll, approvePath, onApproved, children }: {
  /** Asks the server for a code. */
  ask: () => Promise<ScreenAsk>;
  poll: (requestId: string, pollKey: string) => Promise<{ status: "pending" | "approved" | "gone"; token?: string }>;
  /** Where the phone goes to approve `code`, under this server's address. */
  approvePath: (code: string) => string;
  onApproved: (token: string) => void;
  /** What the person should do, above the code. */
  children: ReactNode;
}) {
  const [ask, setAsk] = useState<ScreenAsk | null>(null);
  const [error, setError] = useState("");
  const canvas = useRef<HTMLCanvasElement | null>(null);

  const start = useCallback(async () => {
    setError("");
    try {
      setAsk(await askFor());
    } catch (e) {
      setError(errorSentence(e));
    }
  }, [askFor]);

  useEffect(() => {
    void start();
  }, [start]);

  const approveUrl = ask ? `${window.location.origin}${approvePath(ask.code)}` : "";
  useEffect(() => {
    if (!approveUrl || !canvas.current) return;
    void QRCode.toCanvas(canvas.current, approveUrl, { width: 220, margin: 4 });
  }, [approveUrl]);

  useEffect(() => {
    if (!ask) return;
    let stop = false;
    const tick = async () => {
      if (stop) return;
      try {
        const r = await poll(ask.request_id, ask.poll_key);
        if (r.status === "approved" && r.token) return onApproved(r.token);
        if (r.status === "gone") return void start();
      } catch {
        // quiet: the network blinked; the next tick asks again, and the code stays on screen.
      }
      if (!stop) t = window.setTimeout(tick, 2000);
    };
    let t = window.setTimeout(tick, 2000);
    return () => {
      stop = true;
      window.clearTimeout(t);
    };
  }, [ask, poll, onApproved, start]);

  return (
    <div className="mx-auto flex min-h-screen max-w-3xl flex-col items-center justify-center gap-6 px-4 py-10 text-center" data-testid="station-approve">
      <h1 className="text-3xl font-semibold">Approve this screen</h1>
      {children}
      {ask ? (
        <div className="flex max-w-full flex-col items-center gap-6 sm:flex-row sm:gap-10">
          <Code className="block min-w-0 max-w-full break-all text-6xl font-bold tracking-[0.2em] max-sm:text-5xl" data-testid="station-code" aria-label={`Code ${ask.code.split("").join(" ")}`}>
            {ask.code}
          </Code>
          {/* White in both themes: a phone's camera reads dark on light. */}
          <canvas ref={canvas} className="rounded-lg bg-white dark:bg-white" aria-label="QR code to approve this screen" />
        </div>
      ) : (
        !error && <p className="text-muted">Asking for a code…</p>
      )}
      {error && (
        <p className="text-red-700 dark:text-red-300">
          {error}{" "}
          <button type="button" className="underline" onClick={() => void start()}>
            Try again
          </button>
        </p>
      )}
      <p className="text-sm text-muted">The code works once, for 15 minutes. Nothing is typed on this screen.</p>
    </div>
  );
}
