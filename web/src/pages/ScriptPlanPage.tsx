import { useState } from "react";
import { Link, useParams } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { errorSentence, usePageTitle } from "@cobblr/platform-web";
import { useActiveOrg } from "../auth/ActiveOrgContext";
import { api } from "../lib/api";
import { ScriptPlanLines, ScriptPlanOutcome, type UndoneLine } from "../components/ScriptPlanCard";

/** What became of the plan, for the person who opens it later. */
const ENDED: Record<string, string> = {
  confirming: "This plan is being applied.",
  confirmed: "You agreed to this plan.",
  failed: "This plan was not carried out.",
  expired: "This plan ran out of time.",
  cancelled: "You said no to this plan.",
  replaced: "A newer plan took this one's place.",
};

export function ScriptPlanPage() {
  usePageTitle("Script plan");
  const { id = "" } = useParams();
  const { activeSlug } = useActiveOrg();
  const slug = activeSlug ?? "";
  const qc = useQueryClient();
  const [leaveOut, setLeaveOut] = useState<number[]>([]);
  const [busy, setBusy] = useState(false);
  const [undone, setUndone] = useState<Record<number, UndoneLine>>({});
  const [message, setMessage] = useState("");
  const plan = useQuery({ queryKey: ["script-plan", slug, id], queryFn: () => api.scriptPlan(slug, id), enabled: !!slug && !!id });
  const answer = async (undo: boolean) => {
    setBusy(true);
    try {
      const result = await api.answerScriptPlan(slug, id, undo, leaveOut);
      const results = result.results ?? [];
      if (undo) setUndone((old) => ({ ...old, ...Object.fromEntries(results.filter((r) => results.filter((part) => part.line === r.line).every((part) => part.ok)).map((r) => [r.line, { said: r.message, ok: true }])) }));
      setMessage(result.text ?? result.results?.map((r) => `${r.line}. ${r.summary}: ${r.message}`).join("\n") ?? "Plan answered.");
    } catch (err) { setMessage(errorSentence(err)); }
    finally {
      setBusy(false);
      void qc.invalidateQueries({ queryKey: ["script-plan", slug, id] });
      void qc.invalidateQueries({ queryKey: ["script-plans", slug] });
    }
  };
  if (plan.isLoading) return <p role="status">Loading the plan…</p>;
  if (!plan.data || plan.isError) return <p role="alert">There is no plan here for you.</p>;
  const p = plan.data;
  const lines = p.outcome?.lines ?? [];
  const open = p.status === "open" && Date.parse(p.proposal.expires_at) > Date.now();
  return <div className="min-w-0 space-y-4" data-testid="script-plan-page">
    <h1 className="text-lg font-semibold break-words">{p.summary}</h1>
    <p>{open ? "Nothing has changed. Read every value before agreeing." : ENDED[p.status === "open" ? "expired" : p.status] ?? "This plan is closed."}</p>
    {open && <ScriptPlanLines plan={p.proposal} leaveOut={leaveOut} disabled={busy || !open} onToggle={(line) => setLeaveOut((old) => old.includes(line) ? old.filter((n) => n !== line) : [...old, line])} />}
    {open && <button type="button" disabled={busy} onClick={() => void answer(false)} className="min-h-11 rounded-lg bg-cobble-600 px-4 font-medium text-white hover:bg-cobble-700 disabled:opacity-50">Apply plan</button>}
    {lines.length > 0 && <ScriptPlanOutcome lines={lines} undone={undone} busy={busy} onUndo={(line) => { if (line.ledger_id) { setBusy(true); void api.aiChatUndo(slug, line.ledger_id).then((r) => { setMessage(r.message); if (r.ok) setUndone((old) => ({ ...old, [line.line]: { said: r.message, ok: true } })); }, (err) => setMessage(errorSentence(err))).finally(() => setBusy(false)); } }} />}
    {p.status !== "confirming" && lines.some((l) => l.undoable && l.ledger_id && undone[l.line] === undefined) && <button type="button" disabled={busy} onClick={() => void answer(true)} className="min-h-11 rounded-lg border px-4">Undo whole plan</button>}
    {message && <p role="status" className="whitespace-pre-wrap break-words">{message}</p>}
    <Link to="/approvals" className="inline-flex min-h-11 items-center text-sm text-accent underline-offset-2 hover:underline">Back to approvals</Link>
  </div>;
}
