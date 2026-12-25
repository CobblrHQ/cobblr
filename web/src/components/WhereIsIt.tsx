import { useState } from "react";
import { Link } from "react-router-dom";
import { errorSentence, useToast } from "@cobblr/platform-web";
import { api } from "../lib/api";
import { whereAnswer, type WhereAnswer } from "../lib/where-it-is";

/** "Where is it?" under a search result: answers with the place, in words, on
 *  the card. A thing with no place offers to be placed; a light is lit only
 *  when one is mapped, and only then does a toast say so. */
export function WhereIsIt({ slug, kind, id, detailPath }: { slug: string; kind: string; id: string; detailPath: string | null }) {
  const toast = useToast();
  const [answer, setAnswer] = useState<WhereAnswer | null>(null);
  const [busy, setBusy] = useState(false);
  const ask = async () => {
    setBusy(true);
    try {
      const a = whereAnswer(await api.requestLight(slug, { kind, id }));
      setAnswer(a);
      if (a.lit) toast.success("Its light is on.");
    } catch (e) {
      // A browser's own failure ("Failed to fetch", "Load failed") is never the sentence (#9806).
      toast.error(errorSentence(e));
    } finally { setBusy(false); }
  };
  return (
    <div className="flex flex-wrap items-center gap-x-3">
      <button type="button" disabled={busy} className="text-xs text-accent py-1" onClick={() => void ask()}>Where is it?</button>
      {answer && (
        <span role="status" data-testid="where-answer" className="text-xs text-muted [overflow-wrap:anywhere]">
          {answer.text}
          {!answer.placed && detailPath && <> <Link to={detailPath} className="text-accent underline">Place it</Link></>}
        </span>
      )}
    </div>
  );
}
