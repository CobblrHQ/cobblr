import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { errorSentence, useToast, usePageTitle } from "@cobblr/platform-web";
import { useActiveOrg } from "../auth/ActiveOrgContext";
import { api, type AssistantApproval } from "../lib/api";
import { SettingStepsAnswer } from "../components/SettingStepsAnswer";
import type { OwnerSettingResult } from "@cobblr/platform-contract/person-settings";
import { copyText } from "@cobblr/platform-web/copy-text";
import { onSessionChange } from "../lib/session-identity";

type Result = { kind: "setting" | "start"; id: string; ok: boolean; message: string; owner_results?: OwnerSettingResult[] };
const keyOf = (a: { kind: string; id: string }) => `${a.kind}:${a.id}`;

/** Everything the owner's assistants are waiting on, in one place: settings they
 *  asked to change and prints they were refused starting. Approve or decline one,
 *  tick several, or take them all; each is answered as the owner, in turn, and
 *  each result is shown. Only a signed-in person can answer (the route refuses
 *  every assistant), so nothing here can be pressed for them. */
export function ApprovalsPage() {
  const { activeSlug } = useActiveOrg();
  const [session, setSession] = useState(0);
  useEffect(() => onSessionChange(() => setSession((before) => before + 1)), []);
  return <WorkspaceApprovals key={`${activeSlug ?? ""}:${session}`} />;
}

function WorkspaceApprovals() {
  usePageTitle("Approvals");
  const { activeSlug, activeOrg } = useActiveOrg();
  const slug = activeSlug ?? "";
  const toast = useToast();
  const qc = useQueryClient();
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [results, setResults] = useState<Result[]>([]);
  const list = useQuery({
    queryKey: ["assistant-approvals", slug],
    queryFn: () => api.listAssistantApprovals(slug),
    enabled: !!slug,
    refetchInterval: 30_000,
  });
  const plans = useQuery({ queryKey: ["script-plans", slug], queryFn: () => api.scriptPlans(slug), enabled: !!slug });
  const openPlans = plans.data?.items.filter((p) => (p.status === "open" && Date.parse(p.expires_at) > Date.now()) || p.status === "confirming") ?? [];
  // A secret to hand over is answered on its own page; say so here, where they came looking.
  // role-gate: exact: an admin has no part in the hand-off; the server answers the owner alone.
  const handoff = useQuery({ queryKey: ["secret-handoff", slug], queryFn: () => api.getSecretHandoff(slug), enabled: !!slug && activeOrg?.role === "owner", refetchInterval: 30_000 });
  const secrets = handoff.data?.asks.filter((a) => a.status === "waiting").length ?? 0;
  const items: AssistantApproval[] = list.data?.items ?? [];

  const answer = async (decision: "approve" | "decline", which: AssistantApproval[] | "all") => {
    setBusy(true);
    try {
      const r = await api.answerAssistantApprovals(slug, { decision, ...(which === "all" ? { all: true } : { items: which.map((w) => ({ kind: w.kind, id: w.id })) }) });
      setResults((prev) => [...r.results, ...prev]);
      const failed = r.results.filter((x) => !x.ok).length;
      if (failed) toast.error(`${failed} of ${r.results.length} could not be ${decision === "approve" ? "approved" : "declined"}. See the list below.`);
      else toast.success(r.results.length === 1 ? r.results[0]!.message : `${r.results.length} ${decision === "approve" ? "approved" : "declined"}.`);
      setPicked(new Set());
    } catch (err) {
      toast.error(errorSentence(err));
    } finally {
      setBusy(false);
      void qc.invalidateQueries({ queryKey: ["assistant-approvals", slug] });
      void qc.invalidateQueries({ queryKey: ["attention", slug] });
    }
  };
  // Ticking is for answering several at once; one request has only its own two buttons.
  const several = items.filter((i) => !i.bed && !i.steps).length > 1;
  const chosen = items.filter((i) => !i.steps && picked.has(keyOf(i)));
  const toggle = (i: AssistantApproval) =>
    setPicked((p) => {
      const n = new Set(p);
      if (n.has(keyOf(i))) n.delete(keyOf(i));
      else n.add(keyOf(i));
      return n;
    });

  if (list.isLoading) return <p role="status">Loading what your assistants are waiting on…</p>;
  if (list.isError) return <p role="alert">{errorSentence(list.error)}</p>;
  return (
    <div className="space-y-4" data-testid="approvals-page">
      <p className="text-sm text-muted">
        Things your AI assistants asked for. Nothing changes and nothing starts until you approve it here. The words quoted are the assistant's report of what you said; they cannot be checked as yours.
      </p>
      {plans.isError && <p role="alert">Script plans could not be read.</p>}
      {openPlans.map((p) => <Link key={p.id} to={`/approvals/plans/${p.id}`} className="block rounded-xl border border-line p-3">{p.summary} · Review plan</Link>)}
      {secrets > 0 && (
        <Link to="/configuration/secret-handoff" data-testid="approvals-handoff" className="flex min-h-11 items-center rounded-xl border border-line bg-surface p-3 text-sm font-medium text-accent hover:underline">
          {secrets === 1 ? "A request to hand over a secret is waiting. Answer it" : `${secrets} requests to hand over a secret are waiting. Answer them`}
        </Link>
      )}
      {items.length === 0 && secrets === 0 && openPlans.length === 0 && <p data-testid="approvals-empty">Nothing is waiting for you.</p>}
      {several && (
        <div className="flex flex-wrap gap-2">
          <button type="button" disabled={busy || chosen.length === 0} onClick={() => void answer("approve", chosen)} className="min-h-11 rounded-lg bg-cobble-600 px-4 text-sm font-medium text-white disabled:opacity-50">
            Approve selected{chosen.length ? ` (${chosen.length})` : ""}
          </button>
          <button type="button" disabled={busy || items.every((i) => i.bed || i.steps)} onClick={() => void answer("approve", items.filter((i) => !i.steps && !i.bed))} className="min-h-11 rounded-lg border border-line px-4 text-sm font-medium disabled:opacity-50">
            Approve all ({items.filter((i) => !i.bed && !i.steps).length})
          </button>
        </div>
      )}
      <ul className="space-y-3">
        {items.map((i) => (
          <li key={keyOf(i)} data-testid="approval-row" className="rounded-xl border border-line bg-surface p-3 space-y-2">
            <div className="space-y-1">
              {several && !i.bed && !i.steps && (
                <label className="flex min-h-11 items-center gap-2 text-xs text-muted">
                  <input type="checkbox" className="h-5 w-5 shrink-0" checked={picked.has(keyOf(i))} onChange={() => toggle(i)} aria-label={`Select: ${i.title}`} />
                  Select, to answer several at once
                </label>
              )}
              <span className="block text-sm font-medium break-words">{i.title}</span>
              {i.words && <span className="block text-xs break-words">Your words, as the assistant quotes them: “{i.words}”</span>}
              {i.note && <span className="block text-xs text-muted break-words">{i.note}</span>}
              <span className="block text-xs text-muted">Asked {new Date(i.asked_at).toLocaleString()} · lapses {new Date(i.expires_at).toLocaleString()}</span>
            </div>
            {i.steps && <SettingStepsAnswer slug={slug} request={i} busy={busy} onAnswer={(done) => {
              setResults((before) => [{ kind: i.kind, id: i.id, ...done }, ...before]);
              void qc.invalidateQueries({ queryKey: ["assistant-approvals", slug] });
              void qc.invalidateQueries({ queryKey: ["attention", slug] });
            }} />}
            <div className="flex flex-wrap gap-2">
              {!i.steps && <button type="button" disabled={busy} onClick={() => void answer("approve", [i])} className="min-h-11 rounded-lg bg-cobble-600 px-4 text-sm font-medium text-white disabled:opacity-50">
                {i.bed ? "Bed is clear, start it" : i.kind === "start" ? "Start" : "Approve"}
              </button>}
              <button type="button" disabled={busy} onClick={() => void answer("decline", [i])} className="min-h-11 rounded-lg border border-line px-4 text-sm disabled:opacity-50">
                {i.bed ? "Not now" : i.kind === "start" ? "Don't start" : "Decline"}
              </button>
            </div>
          </li>
        ))}
      </ul>
      {results.length > 0 && (
        <section aria-label="Results" className="space-y-1">
          <h2 className="text-sm font-semibold">Results</h2>
          <ul className="space-y-1">
            {results.map((r) => (
              <li key={`${keyOf(r)}-${r.message}`} data-testid="approval-result" className={`text-sm break-words ${r.ok ? "" : "text-ember-700 dark:text-ember-300"}`}>
                {r.ok ? "Done: " : "Not done: "}
                {r.message}
                {r.owner_results?.map((value) => <div key={value.step} className="space-y-2 rounded-lg border border-line p-3">
                  <p>Step {value.step}: save this token now. It is shown once to you.</p>
                  <code className="block break-all">{value.token}</code>
                  <div className="flex flex-wrap gap-2">
                    <button type="button" className="min-h-11 rounded-lg border border-line px-4 text-sm" onClick={() => void copyText(value.token).then((copied) => { if (!copied) toast.error("Could not copy. Select the token and copy it."); })}>Copy token</button>
                    <button type="button" className="min-h-11 rounded-lg border border-line px-4 text-sm" onClick={() => setResults((before) => before.map((old) => old.id === r.id ? { ...old, owner_results: old.owner_results?.filter((v) => v.step !== value.step) } : old))}>I saved it, hide it</button>
                  </div>
                </div>)}
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}
