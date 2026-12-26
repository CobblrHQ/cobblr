import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { errorSentence, PasswordInput, useConfirm, usePageTitle, useToast } from "@cobblr/platform-web";
import type { HandoffState } from "@cobblr/platform-contract/secret-handoff";
import { useActiveOrg } from "../auth/ActiveOrgContext";
import { api } from "../lib/api";

const PRIMARY = "min-h-11 rounded-lg bg-cobble-600 px-4 text-sm font-medium text-white disabled:opacity-50";
const QUIET = "min-h-11 rounded-lg border border-line px-4 text-sm font-medium disabled:opacity-50";
const FIELD = "min-h-11 w-full rounded-lg border border-line bg-surface px-3 text-sm";

const STATUS: Record<HandoffState["asks"][number]["status"], string> = {
  waiting: "Waiting for you",
  approved: "Approved, not collected yet",
  collected: "Collected",
  declined: "Declined",
  expired: "Expired unanswered",
  lapsed: "Approved, not collected in time",
};

/** The owner's half of handing a stored secret to something outside Cobblr: the
 *  switch, who may receive, and what assistants have asked for. Only the
 *  owner's own sign-in can press anything here. */
export function SecretHandoffPage() {
  usePageTitle("Secret hand-off");
  const { activeSlug, activeOrg } = useActiveOrg();
  // role-gate: exact: an admin has no part here; the server answers the owner alone.
  const notTheirs = !!activeOrg && activeOrg.role !== "owner";
  const slug = activeSlug ?? "";
  const toast = useToast();
  const confirm = useConfirm();
  const qc = useQueryClient();
  const [password, setPassword] = useState("");
  const [name, setName] = useState("");
  const [publicKey, setPublicKey] = useState("");
  const [busy, setBusy] = useState(false);
  const query = useQuery({
    queryKey: ["secret-handoff", slug],
    queryFn: () => api.getSecretHandoff(slug),
    enabled: !!slug && !notTheirs,
    refetchInterval: 30_000,
  });

  const act = async (run: () => Promise<{ message?: string }>, done: string) => {
    setBusy(true);
    try {
      const r = await run();
      toast.success(r.message ?? done);
      return true;
    } catch (err) {
      toast.error(errorSentence(err));
      return false;
    } finally {
      setBusy(false);
      // Typed once, used once.
      setPassword("");
      void qc.invalidateQueries({ queryKey: ["secret-handoff", slug] });
    }
  };

  if (notTheirs) return <p data-testid="handoff-owner-only">The secret hand-off is for the workspace owner.</p>;
  if (query.isLoading) return <p role="status">Loading the secret hand-off…</p>;
  if (query.isError || !query.data) return <p role="alert">{errorSentence(query.error)}</p>;
  const state = query.data;
  const proof = password ? { current_password: password } : {};
  const waiting = state.asks.filter((a) => a.status === "waiting");

  return (
    <div className="space-y-5" data-testid="secret-handoff-page">
      <p className="text-sm text-muted">
        Hand a stored secret, such as an access code or a key, to something outside this server that truly needs it. You add the recipient's public key here. An assistant may ask, and never sees the value. When you approve, the value is encrypted to that key and can be collected once, within 10 minutes.
      </p>

      {state.has_password && (
        <label className="block space-y-1">
          <span className="text-sm font-medium">Your password, to approve, add or switch on</span>
          <PasswordInput autoComplete="current-password" className={FIELD} value={password} onChange={(e) => setPassword(e.target.value)} />
          <span className="block text-xs text-muted">Not needed within 10 minutes of signing in.</span>
        </label>
      )}

      <section className="rounded-xl border border-line bg-surface p-3 space-y-2">
        <p className="text-sm font-medium" data-testid="handoff-switch-state">{state.enabled ? "The secret hand-off is on." : "The secret hand-off is off. Nothing can be asked for or handed over."}</p>
        <button
          type="button"
          disabled={busy}
          className={state.enabled ? QUIET : PRIMARY}
          onClick={async () => {
            if (state.enabled && !(await confirm({ title: "Switch off the secret hand-off?", message: "Recipients and requests are forgotten. Add the recipients again if you switch it back on.", confirmLabel: "Switch off", destructive: true }))) return;
            await act(() => api.setSecretHandoff(slug, { on: !state.enabled, ...proof }), state.enabled ? "Switched off." : "Switched on.");
          }}
        >
          {state.enabled ? "Switch off" : "Switch on"}
        </button>
      </section>

      {waiting.length > 0 && (
        <section className="space-y-3" data-testid="handoff-waiting">
          <h2 className="text-base font-semibold">Waiting for your answer</h2>
          {waiting.map((a) => (
            <div key={a.id} className="rounded-xl border border-line bg-surface p-3 space-y-2">
              <p className="text-sm font-medium break-words">
                {a.assistant === "An assistant" ? a.assistant : `An assistant calling itself “${a.assistant}”`} asks to hand to {a.recipient}:
              </p>
              <ul className="list-disc pl-5 text-sm break-words">{a.secrets.map((s) => <li key={s}>{s}</li>)}</ul>
              <p className="text-xs break-words">Its reason: “{a.reason}”</p>
              <p className="text-xs text-muted break-words">Recipient key {a.fingerprint}. Lapses {new Date(a.expires_at).toLocaleString()}.</p>
              <div className="flex flex-wrap gap-2">
                <button type="button" disabled={busy} className={PRIMARY} onClick={() => void act(() => api.answerSecretHandoff(slug, a.id, "approve", proof), "Approved.")}>Approve</button>
                <button type="button" disabled={busy} className={QUIET} onClick={() => void act(() => api.answerSecretHandoff(slug, a.id, "decline", {}), "Declined.")}>Decline</button>
              </div>
            </div>
          ))}
        </section>
      )}

      <section className="space-y-3">
        <h2 className="text-base font-semibold">Recipients</h2>
        {state.recipients.length === 0 && <p className="text-sm text-muted">No recipient yet.</p>}
        <ul className="space-y-2">
          {state.recipients.map((r) => (
            <li key={r.id} data-testid="handoff-recipient" className="rounded-xl border border-line bg-surface p-3 space-y-1">
              <p className="text-sm font-medium break-words">{r.name}</p>
              <p className="text-xs text-muted">Key {r.fingerprint}{r.last_handed_at ? `. Last handed a secret ${new Date(r.last_handed_at).toLocaleString()}.` : ""}</p>
              {r.old_copies.length > 0 && (
                <p className="text-sm break-words" data-testid="handoff-old-copy">Has an old copy of {r.old_copies.join(", ")}. It changed here since.</p>
              )}
              <button
                type="button"
                disabled={busy}
                className={QUIET}
                onClick={async () => {
                  if (!(await confirm({ title: `Remove ${r.name}?`, message: "Nothing more can be handed to it. A copy it already has stays with it: change the secret to make that copy useless.", confirmLabel: "Remove", destructive: true }))) return;
                  await act(() => api.removeSecretRecipient(slug, r.id), "Removed.");
                }}
              >
                Remove
              </button>
            </li>
          ))}
        </ul>
        {state.enabled && (
          <form
            className="rounded-xl border border-line bg-surface p-3 space-y-2"
            onSubmit={async (e) => {
              e.preventDefault();
              if (await act(() => api.addSecretRecipient(slug, { name, public_key: publicKey, ...proof }), "Added.")) {
                setName("");
                setPublicKey("");
              }
            }}
          >
            <p className="text-sm font-medium">Add a recipient</p>
            <label className="block space-y-1">
              <span className="text-sm">Name</span>
              <input className={FIELD} value={name} maxLength={60} placeholder="Home server" onChange={(e) => setName(e.target.value)} />
            </label>
            <label className="block space-y-1">
              <span className="text-sm">Public key (X25519)</span>
              <input className={FIELD} value={publicKey} autoComplete="off" spellCheck={false} onChange={(e) => setPublicKey(e.target.value)} />
              <span className="block text-xs text-muted">The recipient's helper prints it. Never paste a private key.</span>
            </label>
            <button type="submit" disabled={busy || !name.trim() || !publicKey.trim()} className={PRIMARY}>Add</button>
          </form>
        )}
      </section>

      {state.asks.length > waiting.length && (
        <section className="space-y-2">
          <h2 className="text-base font-semibold">Recent requests</h2>
          <ul className="space-y-1">
            {state.asks.filter((a) => a.status !== "waiting").map((a) => (
              <li key={a.id} className="text-sm break-words">
                {STATUS[a.status]}: {a.secrets.join(", ")} to {a.recipient}, asked by {a.assistant}.
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}
