// /configuration/connect-assistant: connect Claude (or another MCP client) to
// this workspace. The endpoint URL, a one-click token, and a paste-ready
// snippet per client, with clients that cannot connect yet named as such.
import { productName } from "@cobblr/platform-web";
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { Check, KeyRound, Link2, Plug, Printer, Trash2 } from "lucide-react";
import { OWNER_WORDS_SWITCHES, START_SWITCH_LIMIT } from "@cobblr/platform-contract/assistant-start";
import { SegmentedChoice, StatusRow, useLater, useToast, usePageTitle } from "@cobblr/platform-web";
import { TOKEN_ACCESS_LABEL } from "@cobblr/platform-contract/token-access";
import { useActiveOrg } from "../auth/ActiveOrgContext";
import { api } from "../lib/api";
import { assistantClients, mcpEndpoint } from "../lib/assistant-connect";
import { errorSentence } from "@cobblr/platform-web";
import { copySaying } from "@cobblr/platform-web/copy-text";

const SECTION = "rounded-lg border border-line dark:border-slate-600 p-4";

export function ConnectAssistantPage() {
  usePageTitle("Connect an AI assistant");
  const { activeSlug, activeOrg } = useActiveOrg();
  const slug = activeSlug ?? "";
  const toast = useToast();
  const later = useLater();
  const [token, setToken] = useState<string | null>(null);
  const [access, setAccess] = useState<"look" | "change">("change");
  const [copied, setCopied] = useState<string | null>(null);

  // Whether a connector (claude.ai) can sign in here, and the URL it signs in
  // at. The server answers: it knows its public address and whether it is a
  // sandbox with nobody to sign in as.
  const signIn = useQuery({ queryKey: ["oauth-status", slug], queryFn: () => api.oauthStatus(slug), enabled: !!slug, staleTime: 5 * 60_000 });

  const mint = useMutation({
    mutationFn: () =>
      api.createApiToken({
        name: `AI assistant (${slug})`,
        source: "connect-assistant",
        meta: { workspace: slug },
        // This workspace only, and never more than making changes: never the
        // whole account for a token that exists to reach one workspace.
        workspace: slug,
        access,
        expires_at: new Date(Date.now() + 365 * 24 * 3600 * 1000).toISOString(),
      }),
    onSuccess: (r) => setToken(r.token),
    onError: (e) => toast.error(`Couldn't create a token: ${errorSentence(e)}`),
  });

  if (!slug) return <div className="text-sm text-faint">No active workspace.</div>;
  const endpoint = mcpEndpoint(window.location.origin, slug);
  const clients = assistantClients(endpoint, token, signIn.data ? { available: signIn.data.available, url: signIn.data.mcp_url } : null);

  const copy = async (id: string, text: string) => {
    if (!(await copySaying(toast, text, null))) return;
    setCopied(id);
    later.after("copied", 1400, () => setCopied((c) => (c === id ? null : c)));
  };

  return (
    <div className="space-y-4">
      <p className="text-sm text-content dark:text-mortar-200">
        Let your own Claude read and work in <strong>this workspace</strong> over MCP (Model Context Protocol). It acts as you, in this workspace only: never in its settings, members or connections.
      </p>
      <p className="text-xs text-muted dark:text-slate-400" data-testid="token-decides">
        What it may do is decided by its token, or by what you choose when a connector signs in. The Changes setting in the chat here is only for the chat: it does not hold an assistant you connect.
      </p>

      <section className={SECTION + " space-y-2"}>
        <div className="flex items-center gap-2 text-sm font-medium text-content dark:text-slate-100">
          <Plug size={15} className="text-cobble-500" /> Server URL
        </div>
        <div className="flex items-center gap-2">
          <code className="min-w-0 flex-1 break-all rounded-md border border-line dark:border-slate-600 bg-subtle dark:bg-slate-800 px-2 py-1.5 text-xs">{endpoint}</code>
          <button type="button" onClick={() => void copy("url", endpoint)} className="shrink-0 text-xs text-accent hover:underline">
            {copied === "url" ? "Copied" : "Copy"}
          </button>
        </div>
      </section>

      <section className={SECTION + " space-y-2"}>
        <div className="flex items-center gap-2 text-sm font-medium text-content dark:text-slate-100">
          <KeyRound size={15} className="text-cobble-500" /> Token
        </div>
        <StatusRow
          state={token ? "made" : "none"}
          className="space-y-2"
          testId="assistant-token"
          states={{
            made: (
              <p className="text-xs text-content dark:text-slate-300">
                <Check size={12} className="mr-1 inline text-emerald-500" />
                Created, for this workspace only. {access === "look" ? "It may only look: this server refuses every change it tries." : "It may look and make changes. Deletes, and anything that cannot be undone, ask you first."} It is already filled into the steps below, and this is the only time it is shown. It expires in a year.
              </p>
            ),
            none: (
              <div className="flex flex-wrap items-center gap-3">
                <div className="w-full">
                  <SegmentedChoice
                    stack
                    label="What it may do"
                    value={access}
                    onChange={setAccess}
                    options={[
                      { value: "look", label: TOKEN_ACCESS_LABEL.look, hint: "Reads this workspace's records. Changes nothing, whatever it is asked." },
                      { value: "change", label: TOKEN_ACCESS_LABEL.change, hint: "Also adds, edits and moves records and runs actions. Deletes, and anything that cannot be undone, ask you first." },
                    ]}
                  />
                </div>
                <button
                  type="button"
                  onClick={() => mint.mutate()}
                  disabled={mint.isPending}
                  className="rounded-md bg-cobble-600 px-3 py-1.5 text-sm text-white hover:bg-cobble-700 disabled:opacity-60"
                >
                  {mint.isPending ? "Creating…" : "Create a token for my assistant"}
                </button>
                <span className="text-xs text-muted dark:text-slate-400">The steps below fill it in for you.</span>
              </div>
            ),
          }}
          // Before one is made and right after: where tokens are seen and revoked (#5774).
          always={
            <p className="text-xs text-muted dark:text-slate-400">
              See or revoke tokens any time under{" "}
              <Link to="/configuration/tokens" className="text-accent hover:underline">API tokens</Link>.
            </p>
          }
        />
      </section>

      {clients.map((c) => (
        <section key={c.id} className={SECTION + " space-y-2"} data-client={c.id} data-status={c.status}>
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <div className="text-sm font-medium text-content dark:text-slate-100">{c.label}</div>
            <span className={"text-[11px] " + (c.status === "ready" ? "text-faint dark:text-slate-500" : "text-amber-800 dark:text-amber-300")}>
              {c.status === "ready" ? c.where : "Not available yet"}
            </span>
          </div>
          {c.steps.map((s) => (
            <p key={s} className="text-xs text-muted dark:text-slate-400">{s}</p>
          ))}
          {c.snippet && (
            <div className="relative">
              <button
                type="button"
                onClick={() => void copy(c.id, c.snippet!)}
                className="absolute right-2 top-2 z-10 rounded border border-line dark:border-slate-600 bg-surface/80 dark:bg-slate-900/80 px-2 py-1 text-xs text-muted hover:text-content"
              >
                {copied === c.id ? "Copied" : "Copy"}
              </button>
              <pre tabIndex={0} className="overflow-x-auto rounded-md border border-line dark:border-slate-700 bg-slate-950 p-4 pr-16 text-xs leading-relaxed text-slate-200"><code>{c.snippet}</code></pre>
            </div>
          )}
        </section>
      ))}

      {signIn.data?.available && <ConnectedApps />}
      {activeOrg?.role === "owner" && <MayStartPrints slug={slug} />}
    </div>
  );
}

/** What each switch lets an assistant do on the owner's words. One row of
 *  switches per connection; every one is off until the owner turns it on. */
const WORDS_SWITCHES = [
  { which: "may-start-prints", field: "may_start_prints", label: OWNER_WORDS_SWITCHES["start-a-print"].label, icon: Printer, says: "start a file already on a Bambu printer's card, but only with the words you gave it, and every refusal still holds: a held, busy or locked printer, or one that just finished with the bed not said to be empty" },
  { which: "may-delete-records", field: "may_delete_records", label: OWNER_WORDS_SWITCHES["delete-a-record"].label, icon: Trash2, says: "delete one record you named, only with the words you gave it. It goes to Recently deleted, you are told with an Undo, and a whole table, a member, a workspace or files in bulk still wait for your tap" },
  { which: "may-answer-camera-watch", field: "may_answer_camera_watch", label: OWNER_WORDS_SWITCHES["answer-camera-watch"].label, icon: Printer, says: "answer whether every printer's camera is watched for failures, with the words you gave it" },
] as const;

/** The owner's switches, per assistant connection: may it act when they tell
 *  it to. Off for every connection until they turn each on. */
function MayStartPrints({ slug }: { slug: string }) {
  const qc = useQueryClient();
  const toast = useToast();
  const key = ["assistant-connections", slug];
  const list = useQuery({ queryKey: key, queryFn: () => api.assistantConnections(slug) });
  const set = useMutation({
    mutationFn: (v: { kind: "token" | "grant"; id: string; enabled: boolean; which: (typeof WORDS_SWITCHES)[number]["which"] }) => api.setAssistantMayStart(slug, v.kind, v.id, v.enabled, v.which),
    onSuccess: (_r, v) => {
      toast.success(v.enabled ? "Turned on. That assistant may now do it when you tell it to." : "Turned off. It can no longer do it.");
      void qc.invalidateQueries({ queryKey: key });
    },
    onError: (e) => toast.error(`Couldn't change it: ${errorSentence(e)}`),
  });
  const items = list.data?.items ?? [];
  return (
    <section className={SECTION + " space-y-2"} data-testid="may-start-prints">
      <div className="flex items-center gap-2 text-sm font-medium text-content dark:text-slate-100">
        <Printer size={15} className="text-cobble-500" /> What an assistant may do when you tell it to
      </div>
      <p className="text-xs text-muted dark:text-slate-400">
        Per assistant and per thing. Off until you turn it on. With a switch on, that assistant may {WORDS_SWITCHES.map((w) => w.says).join("; or ")}. It does nothing else.
      </p>
      <p className="text-xs text-amber-800 dark:text-amber-300" data-testid="may-start-limit">{START_SWITCH_LIMIT}</p>
      {items.length === 0 ? (
        <p className="text-xs text-muted dark:text-slate-400">{list.isLoading ? "Checking…" : "No assistant is connected to this workspace yet. Create a token or connect an app above."}</p>
      ) : (
        <ul className="divide-y divide-line dark:divide-slate-700">
          {items.map((c) => (
            <li key={`${c.kind}:${c.id}`} className="space-y-1 py-2">
              <div className="min-w-0">
                <div className="text-sm text-content dark:text-mortar-100">{c.name}</div>
                <div className="text-[11px] text-muted dark:text-slate-400">
                  {c.how === "connector" ? "Connected app" : "API token"} · {c.last_used_at ? `last used ${new Date(c.last_used_at).toLocaleDateString()}` : "not used yet"}
                </div>
              </div>
              {WORDS_SWITCHES.map((w) => (
                <label key={w.which} className="flex items-center gap-2 text-xs text-muted dark:text-slate-300">
                  <input
                    type="checkbox"
                    role="switch"
                    aria-label={`${w.label}: ${c.name}`}
                    checked={c[w.field]}
                    disabled={set.isPending}
                    onChange={(e) => set.mutate({ kind: c.kind, id: c.id, enabled: e.target.checked, which: w.which })}
                  />
                  <span className="min-w-0 flex-1">{w.label}</span>
                  {c[w.field] ? "On" : "Off"}
                </label>
              ))}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

/** The connectors that signed in as you (claude.ai, say), each held to one
 *  workspace and an access level, and the way to end one. */
function ConnectedApps() {
  const qc = useQueryClient();
  const toast = useToast();
  const grants = useQuery({ queryKey: ["oauth-grants"], queryFn: api.myOAuthGrants });
  const disconnect = useMutation({
    mutationFn: (id: string) => api.revokeOAuthGrant(id),
    onSuccess: () => {
      toast.success(`Disconnected. It can no longer reach ${productName()}.`);
      void qc.invalidateQueries({ queryKey: ["oauth-grants"] });
    },
    onError: (e) => toast.error(`Couldn't disconnect it: ${errorSentence(e)}`),
  });
  const items = grants.data?.items ?? [];
  return (
    <section className={SECTION + " space-y-2"} data-testid="connected-apps">
      <div className="flex items-center gap-2 text-sm font-medium text-content dark:text-slate-100">
        <Link2 size={15} className="text-cobble-500" /> Connected apps
      </div>
      {items.length === 0 ? (
        <p className="text-xs text-muted dark:text-slate-400">
          {grants.isLoading ? "Checking…" : "None yet. A connector you approve shows here, in every workspace it can reach."}
        </p>
      ) : (
        <ul className="divide-y divide-line dark:divide-slate-700">
          {items.map((g) => (
            <li key={g.id} className="flex items-center gap-3 py-2">
              <div className="min-w-0 flex-1">
                <div className="text-sm text-content dark:text-mortar-100">{g.client_name || g.redirect_host || "An AI assistant"}</div>
                <div className="text-[11px] text-muted dark:text-slate-400">
                  {g.org_name} · {g.access === "look" ? "look only" : "look and make changes"} ·{" "}
                  {g.last_used_at ? `last used ${new Date(g.last_used_at).toLocaleDateString()}` : "not used yet"}
                </div>
              </div>
              <button
                type="button"
                disabled={disconnect.isPending}
                onClick={() => disconnect.mutate(g.id)}
                className="shrink-0 rounded border border-line dark:border-slate-600 px-2.5 py-1 text-xs text-muted hover:text-ember-500 hover:border-ember-400 disabled:opacity-50"
              >
                Disconnect
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
