import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { errorSentence, useToast } from "@cobblr/platform-web";
import { Link } from "react-router-dom";
import { api } from "../lib/api";

type Entry = { id: string; title: string; when?: string; body?: string; action?: Record<string, string> };

/** Prints an assistant was refused starting, waiting for the owner's own tap.
 *  Start runs it as them and reads the printer again first; Don't start closes
 *  it. Only a signed-in person can press these (the route refuses every
 *  assistant); the same two buttons ride on the request's notification. */
export function StartRequestCard({ slug, entries }: { slug: string; entries: Entry[] }) {
  const toast = useToast();
  const qc = useQueryClient();
  const [busy, setBusy] = useState<string | null>(null);
  const [said, setSaid] = useState<Record<string, string>>({});
  const answer = async (e: Entry, how: "start" | "decline") => {
    setBusy(e.id);
    try {
      const r = e.action?.setting_request
        ? await api.answerAssistantSetting(slug, e.id, how === "start" ? "approve" : "decline")
        : await api.answerAssistantStart(slug, e.id, how);
      toast.success(r.message);
      setSaid((m) => ({ ...m, [e.id]: r.message }));
    } catch (err) {
      toast.error(errorSentence(err));
    } finally {
      setBusy(null);
      void qc.invalidateQueries({ queryKey: ["attention", slug] });
    }
  };
  const shown = entries.filter((e) => !said[e.id]);
  if (!shown.length) return null;
  return (
    <li data-testid="start-request-card" className="rounded-xl border border-amber-300 dark:border-amber-800 bg-amber-50/70 dark:bg-amber-950/20 p-3 space-y-2">
      <p className="text-[10px] uppercase tracking-widest text-faint dark:text-slate-500">Your assistants are asking</p>
      <ul className="space-y-3">
        {shown.map((e) => (
          <li key={e.id} className="text-sm space-y-1">
            <div className="font-medium break-words">{e.title}</div>
            {e.when && <div className="text-xs text-faint dark:text-slate-400">{e.when}</div>}
            {e.body && <p className="text-xs whitespace-pre-wrap break-words text-content dark:text-mortar-100">{e.body}</p>}
            {!e.action?.setting_request && <p className="text-xs text-faint dark:text-slate-400">{e.action?.bed ? "Look at the bed first: your press is your word that it is clear. It lapses in a day." : "Start only when the bed is clear. It lapses in 30 minutes."}</p>}
            <div className="flex flex-wrap gap-2">
              <button type="button" disabled={busy === e.id} onClick={() => void answer(e, "start")} className="min-h-11 rounded-lg bg-cobble-600 px-4 text-sm font-medium text-white disabled:opacity-50">{e.action?.setting_request ? "Approve" : e.action?.bed ? "Bed is clear, start it" : "Start"}</button>
              <button type="button" disabled={busy === e.id} onClick={() => void answer(e, "decline")} className="min-h-11 rounded-lg border border-line dark:border-slate-600 px-4 text-sm">{e.action?.setting_request ? "Decline" : e.action?.bed ? "Not now" : "Don't start"}</button>
            </div>
          </li>
        ))}
      </ul>
      <Link to="/approvals" className="inline-flex min-h-11 items-center text-sm text-accent hover:underline">Review and answer them all together</Link>
    </li>
  );
}
