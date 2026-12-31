import { useState } from "react";
import { Link } from "react-router-dom";
import { errorSentence, usePageTitle } from "@cobblr/platform-web";
import { countOf } from "@cobblr/platform-contract/plural";
import type { NumberCheckResult, NumberReport } from "@cobblr/platform-contract/number-checks";
import { useActiveOrg } from "../auth/ActiveOrgContext";
import { SettingsSection } from "../components/SettingsSection";
import { api } from "../lib/api";

const summary = "min-h-11 cursor-pointer py-3 text-sm text-muted";

/** Differences first, then what stopped, then the areas with nothing to act on. */
const urgency = (check: NumberCheckResult) => check.count ? 0 : check.status === "unfinished" ? 1 : 2;

function quietAnswer(check: NumberCheckResult): string {
  if (check.status === "not_compared") return "not compared";
  if (!check.notCompared) return "agrees";
  return check.notCompared.count === null ? "no differences, some not compared" : `no differences, ${check.notCompared.count} not compared yet`;
}

export function NumberChecksPage() {
  usePageTitle("Do the numbers agree?");
  const { activeOrg, activeSlug } = useActiveOrg();
  const [answer, setAnswer] = useState<{ slug: string; report?: NumberReport; error?: string } | null>(null);
  const [running, setRunning] = useState(false);
  const shown = answer?.slug === activeSlug ? answer : null;
  const report = shown?.report;
  if (!activeOrg || !["owner", "admin"].includes(activeOrg.role)) return <p>Only workspace owners and admins can check the numbers.</p>;
  const run = async () => {
    setRunning(true); setAnswer(null);
    try { setAnswer({ slug: activeSlug, report: await api.runNumberChecks(activeSlug) }); }
    catch (e) { setAnswer({ slug: activeSlug, error: errorSentence(e, "The check could not run. Try again.") }); }
    finally { setRunning(false); }
  };
  const checks = [...(report?.checks ?? [])].sort((a, b) => urgency(a) - urgency(b));
  const loud = checks.filter(check => urgency(check) < 2);
  const quiet = checks.filter(check => urgency(check) === 2);
  const reasons = [...new Set(checks.flatMap(check => check.notCompared ? [check.notCompared.reason] : []))];
  return <div className="min-w-0 space-y-4 break-words">
    <button type="button" className="min-h-11 rounded bg-cobble-600 px-4 py-2 text-sm font-medium text-white hover:bg-cobble-700 disabled:opacity-50" disabled={running} onClick={run}>{running ? "Running…" : "Run checks"}</button>
    {/* The button shows that it is running; a screen reader hears it here. */}
    <p role="status" aria-live="polite" className={running ? "sr-only" : report ? "text-lg font-semibold text-content" : "text-sm text-muted"}>{running ? "Running" : shown?.error ?? report?.answer ?? "Never run"}</p>
    {report?.notCompared && <details>
      <summary className={summary}>{report.notCompared}</summary>
      <ul className="space-y-1 text-sm text-muted">{reasons.map(reason => <li key={reason}>{reason}</li>)}</ul>
    </details>}
    {loud.map(check => <SettingsSection key={check.id} title={`${check.name}: ${[check.count ? countOf(check.count, "difference") : "", check.status === "unfinished" ? "could not finish" : ""].filter(Boolean).join(", ")}`}>
      {check.note && <p className="text-sm">{check.note}</p>}
      <ul>{check.examples.map((example, i) => <li key={`${example.id}-${i}`}><Link className="inline-block min-h-11 py-2 text-sm underline" to={example.href}>{example.label}</Link></li>)}</ul>
      {check.examples.length > 0 && (check.count ?? 0) > check.examples.length && <p className="text-sm text-muted">Showing {check.examples.length} of {check.count}.</p>}
    </SettingsSection>)}
    {quiet.length > 0 && <ul className="divide-y divide-line rounded-xl border border-line bg-surface px-4 text-sm dark:border-slate-700 dark:bg-slate-900">
      {quiet.map(check => <li key={check.id} className="py-2"><span className="text-content">{check.name}</span>: <span className="text-muted">{quietAnswer(check)}</span></li>)}
    </ul>}
    {report && <details>
      <summary className={summary}>What this compares</summary>
      <dl className="space-y-3 text-sm">{report.checks.map(check => <div key={check.id}><dt className="font-medium text-content">{check.name}</dt><dd className="text-muted">{check.compares} {check.limits}</dd></div>)}</dl>
    </details>}
    {report && <p className="text-sm text-muted">Checked {new Date(report.at).toLocaleString()}. Results are kept on this page only.</p>}
    <p className="text-sm text-muted">What is on the shelf itself is not counted.</p>
  </div>;
}
