import { useState } from "react";
import { copyText } from "./copy-text";
import { useLater } from "./use-later";

/** A copy button for text already on the page, where there are no toasts: the
 *  button itself says how it went. */
export function CopyLine({ text, label, className }: { text: string; label: string; className?: string }) {
  const later = useLater();
  const [said, setSaid] = useState<string | null>(null);
  return (
    <button
      type="button"
      className={className}
      onClick={async () => {
        const done = await copyText(text);
        if (!later.alive) return;
        setSaid(done ? "Copied" : "Select the text and copy it yourself");
        later.after("said", 4000, () => setSaid(null));
      }}
    >
      {said ?? label}
    </button>
  );
}
