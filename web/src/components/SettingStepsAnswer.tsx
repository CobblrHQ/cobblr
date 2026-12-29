import { useState, type FormEvent } from "react";
import { errorSentence, SecretInput } from "@cobblr/platform-web";
import { api, type AssistantApproval, type SettingStepsAnswer as Answer } from "../lib/api";

export function SettingStepsAnswer({ slug, request, busy, onAnswer }: { slug: string; request: AssistantApproval; busy: boolean; onAnswer: (answer: Answer) => void }) {
  const [credentials, setCredentials] = useState<Record<string, Record<string, string>>>({});
  const [password, setPassword] = useState("");
  const [archive, setArchive] = useState<File | null>(null);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy || sending) return;
    setSending(true);
    setError(null);
    try {
      const privateInput: Record<string, Record<string, unknown>> = {};
      for (const [index, step] of (request.steps ?? []).entries()) {
        if (step.input !== "credentials") continue;
        privateInput[String(index)] = Object.fromEntries(Object.entries(credentials[String(index)] ?? {}).filter(([, value]) => value !== ""));
      }
      const done = await api.approveSettingSteps(slug, request.id, { current_password: password, owner_credentials: privateInput }, archive);
      setCredentials({});
      setPassword("");
      setArchive(null);
      onAnswer(done);
    } catch (err) {
      setError(errorSentence(err));
    } finally {
      setSending(false);
    }
  };
  return <form onSubmit={(event) => void submit(event)} className="space-y-3">
    <ol className="list-decimal pl-5 space-y-3">
      {request.steps?.map((step, index) => <li key={index}>
        <p className="text-sm font-medium">{step.label}</p>
        <ul className="text-xs break-words">{step.values.map((value, i) => <li key={i}>{value}</li>)}</ul>
        {step.credential_fields?.map((field) => <label key={field.key} className="block text-sm">
          Step {index + 1}: {field.label}
          {field.choices ? <select required value={credentials[String(index)]?.[field.key] ?? ""} onChange={(event) => setCredentials((before) => ({ ...before, [String(index)]: { ...before[String(index)], [field.key]: event.target.value } }))} className="block w-full min-h-11 rounded-lg border border-line bg-surface px-3">
            <option value="">Choose…</option>{field.choices.map((choice) => <option key={choice.value} value={choice.value}>{choice.label}</option>)}
          </select> : <SecretInput secret={field.secret} what={field.label} value={credentials[String(index)]?.[field.key] ?? ""} onChange={(event) => setCredentials((before) => ({ ...before, [String(index)]: { ...before[String(index)], [field.key]: event.target.value } }))} className="block w-full min-h-11 rounded-lg border border-line bg-surface px-3" />}
        </label>)}
      </li>)}
    </ol>
    {request.steps?.some((step) => step.input === "backup") && <label className="block text-sm">Backup file (must match the SHA-256 shown)
      <input type="file" accept=".zip" onChange={(event) => setArchive(event.target.files?.[0] ?? null)} className="block w-full min-h-11" />
    </label>}
    <p className="text-xs text-muted">Private input goes only to the setting you approve. It is never given to the assistant, the activity log or a notification.
      {request.steps?.some((step) => step.token_delivery === "owner") && " A token addressed to you is shown once here."}
      {request.steps?.some((step) => step.token_delivery === "recipient") && " A token addressed to a machine is encrypted for it; no value is shown here. If it is not collected in time, it is revoked."}
    </p>
    <label className="block text-sm">Your current password (unless you signed in in the last ten minutes)
      <SecretInput secret what="current password" value={password} onChange={(event) => setPassword(event.target.value)} className="block w-full min-h-11 rounded-lg border border-line bg-surface px-3" />
    </label>
    {error && <p role="alert">{error}</p>}
    <button type="submit" disabled={busy || sending} className="min-h-11 rounded-lg bg-cobble-600 px-4 text-sm font-medium text-white disabled:opacity-50">{sending ? "Running steps…" : "Approve these steps"}</button>
  </form>;
}
