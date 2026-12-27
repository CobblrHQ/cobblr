// A box for entry without the mouse: type a code or a name and press Enter. A
// barcode scanner that types does exactly that, so it works here too.
//
// The box is never disabled while a line saves: the next code would be typed
// into nothing and lost. Codes are handled one after another, in the order they
// were read.
import { useRef, useState } from "react";
import { errorSentence } from "./MutationError";

export interface ScanAnswer {
  ok: boolean;
  /** What happened, in a sentence: "Added 1 × M4 nut." */
  message: string;
}

export function ScanBox({ label, onCode, autoFocus }: { label: string; onCode: (code: string) => Promise<ScanAnswer>; autoFocus?: boolean }) {
  const [text, setText] = useState("");
  const [answers, setAnswers] = useState<Array<ScanAnswer & { key: number }>>([]);
  const [waiting, setWaiting] = useState(0);
  const queue = useRef<Promise<unknown>>(Promise.resolve());
  const count = useRef(0);
  const handler = useRef(onCode);
  handler.current = onCode;

  function take(code: string) {
    setWaiting((n) => n + 1);
    queue.current = queue.current.then(async () => {
      let answer: ScanAnswer;
      try {
        answer = await handler.current(code);
      } catch (e) {
        answer = { ok: false, message: `${code}: ${errorSentence(e)}` };
      }
      const key = ++count.current;
      setAnswers((a) => [{ ...answer, key }, ...a].slice(0, 3));
      setWaiting((n) => n - 1);
    });
  }

  return (
    <div className="space-y-1">
      <label className="block">
        <span className="block text-xs text-muted mb-1">{label}</span>
        <input
          className="input min-h-11 w-full"
          value={text}
          aria-label={label}
          autoFocus={autoFocus}
          autoComplete="off"
          enterKeyHint="done"
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key !== "Enter") return;
            e.preventDefault();
            const code = text.trim();
            if (!code) return;
            setText("");
            take(code);
          }}
        />
      </label>
      <div role="status" className="text-xs">
        {waiting > 0 && <p className="text-muted">Saving {waiting}…</p>}
        {answers.map((a) => (
          <p key={a.key} className={a.ok ? "text-muted" : "text-ember-700 dark:text-ember-300"}>{a.message}</p>
        ))}
      </div>
    </div>
  );
}

/** Automatic entry requires a declared identifier, never a search title. */
export function onlyMatch<T extends { title: string; id?: string; fields?: Record<string, unknown> }>(found: readonly T[], code: string): T | null {
  const wanted = code.trim().toLowerCase();
  const exact = found.filter((f) => [f.id, f.fields?.record_number, f.fields?.barcode, f.fields?.sku].some((v) => typeof v === "string" && v.trim().toLowerCase() === wanted));
  return exact.length === 1 ? exact[0]! : null;
}
