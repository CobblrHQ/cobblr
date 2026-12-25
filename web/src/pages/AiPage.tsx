// /configuration/ai — where a workspace's AI comes from, and what it costs.
//
// Ordered by the question a visitor actually has:
//   1. Is AI on here?             AiAvailabilityBanner — the SERVER's answer.
//   2. What's powering it?        SharedAiSection (personal connections routed
//                                 in) then the workspace's own keys.
//   3. What does each job use?    Capability defaults.
//   4. What has it cost?          This month + recent calls.
//
// Two bugs shaped this layout, both worth not repeating:
//
//   - The page answered "is AI configured" by counting WORKSPACE providers,
//     which is only one of the ways a workspace gets AI. A workspace whose AI
//     came from a shared personal connection was told "No AI providers
//     configured" while Ask Cobb worked fine. The banner now reads the same
//     canonical status every other AI surface reads, so this page cannot
//     disagree with the rest of the app.
//
//   - The owner's controls for WHICH shared AI is active (and for turning
//     sharing off) used to live on the /configuration hub and were dropped in
//     the sections revamp, leaving a workspace with two approved AIs no way to
//     switch. They live here now, next to everything else about AI.

import { productName } from "@cobblr/platform-web";
import { aiAvailabilityKeys } from "../lib/ai-availability-keys";
import { useEffect, useMemo, useState } from "react";
import { CredentialFields, credentialsToSave } from "../components/CredentialFields";
import { ProviderSetupSteps } from "../components/ProviderSetupSteps";
import { AiCallModel } from "../components/AiCallModel";
import { redirectNote } from "@cobblr/platform-contract/ai-models";
import { Link } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Info, Pencil, Plus, Sparkles, Trash2 } from "lucide-react";
import { Modal, MoneyInput, SegmentedChoice, useToast, useConfirm, usePageTitle, useOnceQuiet } from "@cobblr/platform-web";
import { formatMoney, formatStoredMoney, toCents } from "@cobblr/platform-contract/money";
import { capabilityLabel } from "../lib/ai-capability-labels";
import { connectionsNotUsedIn, routesWith } from "../lib/unused-connections";
import type { ConnRoute, ConnectionVerification, UserConnection } from "../lib/api";
import {
  api,
  type AiProvider,
  type AiProviderDef,
  type AiCapabilityDefault,
  type AiActivityItem,
  type WorkspaceAiOffer,
} from "../lib/api";
import { useActiveOrg } from "../auth/ActiveOrgContext";
import { roleSatisfies } from "@cobblr/platform-contract/org-roles";
import { TestConnectionButton, VerificationBadge } from "../components/ConnectionState";
import { keyRefusedBy, refusalDialog, verificationToast } from "../lib/connection-state";
import { useAiStatus } from "../components/AiStatusNotice";
import { WhoAnswersSection } from "../components/WhoAnswersSection";
import { modelWords } from "../lib/ai-chain";
import { promptCacheWords } from "../lib/ai-prompt-cache";
import { ModelChoiceOptions } from "../components/ModelChoiceOptions";
import { PayloadView, usageLine } from "../components/PayloadView";
import { HowCobbDid } from "../components/HowCobbDid";
import { FEED_SCROLL, FEED_SCROLL_INNER } from "../lib/feed";
import { NO_AI_HERE } from "@cobblr/platform-contract/no-ai-words";
import { errorSentence } from "@cobblr/platform-web";

export function AiPage() {
  usePageTitle("AI");
  const { activeSlug, activeOrg } = useActiveOrg();
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState<AiProvider | null>(null);
  const [editingCapability, setEditingCapability] = useState<string | null>(null);

  const catalogueQ = useQuery({
    queryKey: ["ai-catalogue", activeSlug],
    queryFn: () => api.listAiProviderCatalogue(activeSlug),
    enabled: !!activeSlug,
  });
  const providersQ = useQuery({
    queryKey: aiAvailabilityKeys.providers(activeSlug),
    queryFn: () => api.listAiProviders(activeSlug),
    enabled: !!activeSlug,
  });
  const capDefaultsQ = useQuery({
    queryKey: aiAvailabilityKeys.capabilityDefaults(activeSlug),
    queryFn: () => api.listAiCapabilityDefaults(activeSlug),
    enabled: !!activeSlug,
  });
  // Connections routed into this workspace, so a job can be pinned to one.
  // Same key as the section below, so they share one fetch.
  const sharesQ = useQuery({
    queryKey: aiAvailabilityKeys.shares(activeSlug),
    queryFn: () => api.listAiShares(activeSlug),
    enabled: !!activeSlug,
  });
  const summaryQ = useQuery({
    queryKey: ["ai-usage-summary", activeSlug],
    queryFn: () => api.getAiUsageSummary(activeSlug),
    enabled: !!activeSlug,
  });
  const callsQ = useQuery({
    queryKey: ["ai-calls", activeSlug],
    queryFn: () => api.listAiCalls(activeSlug, 25),
    enabled: !!activeSlug,
  });

  const defByPid = useMemo(() => {
    const m = new Map<string, AiProviderDef>();
    for (const d of catalogueQ.data?.items ?? []) m.set(d.id, d);
    return m;
  }, [catalogueQ.data]);

  const capDefaultsByCapability = useMemo(() => {
    const m = new Map<string, AiCapabilityDefault>();
    for (const r of capDefaultsQ.data?.items ?? []) m.set(r.capability, r);
    return m;
  }, [capDefaultsQ.data]);
  // Is there any workspace-owned provider you could actually pin a job to? When
  // there isn't (e.g. AI is provided only by the plan), the pencil would open a
  // dead-end modal - so the row shows an inline hint instead (reported 2026-07-31).
  const canPin = (cap: string): boolean =>
    (providersQ.data?.items ?? []).some(
      (p) => p.enabled && defByPid.get(p.provider_id)?.capabilities[cap as never] !== undefined && (cap !== "personal-document-read" || defByPid.get(p.provider_id)?.locality === "local"),
    );

  // Drawn once every section has its answer: each one lands above the buttons
  // below it, and a finger on its way to one taps the page instead.
  const settled = useOnceQuiet();

  return (
    <>
    {!settled && <p className="text-sm text-muted">Loading AI settings…</p>}
    <div className={settled ? "space-y-6" : "hidden"}>
      {/* The SERVER's answer to "is AI usable here", same signal every other AI
          surface reads (AiOffNotice on scan / match / build). This page used to
          answer that question itself by counting workspace providers, which is
          only one of the ways a workspace gets AI — so it announced "No AI
          providers configured" on a workspace whose AI was working, powered by
          a shared personal connection. Reading the canonical status means this
          page cannot contradict the rest of the app again. */}
      <AiAvailabilityBanner onAdd={() => setAdding(true)} />

      {/* ONE list of everything that can power AI here, whatever it came from.
          Splitting workspace keys from shared personal connections made the
          reader do the merge themselves, and it was the split that let the page
          claim "no providers" while a shared connection was serving every call. */}
      <ConnectionsSection
        slug={activeSlug}
        providers={providersQ.data?.items ?? []}
        defByPid={defByPid}
        onAdd={() => setAdding(true)}
        onEdit={setEditing}
      />

      <WhoAnswersSection />

      {/* Said where AI is set up, because the text goes to whichever AI
          answers (#4798, the owner's decision): the person's own assistant
          reads their notes, and nothing else does. */}
      <section className="rounded-xl border border-line dark:border-slate-700 bg-surface dark:bg-slate-900 p-4" data-testid="what-cobb-reads">
        <h2 className="text-sm font-semibold text-content dark:text-mortar-100">What Cobb reads</h2>
        <p className="text-xs text-muted dark:text-slate-400 mt-1">
          Cobb can read your notes to answer you, along with the rest of the records you can see. So can an assistant you
          connect over MCP as yourself. What it reads is sent to the AI that answers. Your notes are never shown to other
          people, to anyone you share with, or to other features. Turn off &quot;Read my data&quot; in Cobb&apos;s chat to keep
          it from reading anything.
        </p>
      </section>

      <AutoPickPhotosSection
        slug={activeSlug}
        canEdit={roleSatisfies(activeOrg?.role, ["owner", "admin"])}
      />

      <section className="rounded-xl border border-line dark:border-slate-700 bg-surface dark:bg-slate-900 p-4">
        <h2 className="text-sm font-semibold text-content dark:text-mortar-100">
          What each job uses
        </h2>
        <p className="text-xs text-faint mt-0.5 mb-1">
          Pin a job to a particular provider and model. Anything left on
          automatic uses whatever AI is available. Who reads personal documents is set under Who does what, in order.
        </p>
        <div className="divide-y divide-line dark:divide-slate-700">
          {capDefaultsQ.data?.all_capabilities.map((cap) => {
            const row = capDefaultsByCapability.get(cap);
            return (
              <div key={cap} className="flex items-center gap-3 py-2.5">
                <div className="min-w-0 flex-1">
                  <div className="text-sm text-content dark:text-mortar-100">
                    {capabilityLabel(cap)}
                  </div>
                  <div className="text-[10px] font-mono text-faint truncate">{cap}</div>
                </div>
                <div className="flex items-center gap-2 text-sm shrink-0">
                  {row ? (
                    <span className="text-right">
                      {/* A job pinned to a connection names the connection: its
                          provider id alone read as a workspace provider that
                          does not exist here. */}
                      <span className="text-muted">{row.credential_id ? pinnedConnectionName(row.credential_id, sharesQ.data?.items ?? []) : row.provider_id}</span>
                      <span className="mx-1 text-faint">·</span>
                      <span className="text-xs" title={row.model}>{modelWords(row.model, defByPid.get(row.provider_id)?.modelNotes?.[row.model]?.label)}</span>
                    </span>
                  ) : (
                    <span className="text-xs text-faint">automatic</span>
                  )}
                  {row || canPin(cap) ? (
                    <button
                      title={`Change what ${capabilityLabel(cap)} uses`}
                      type="button"
                      onClick={() => setEditingCapability(cap)}
                      aria-label={`Change what ${capabilityLabel(cap)} uses`}
                      className="p-1.5 text-muted hover:text-content dark:hover:text-slate-200 rounded hover:bg-subtle dark:hover:bg-slate-800"
                    >
                      <Pencil className="h-4 w-4" />
                    </button>
                  ) : (
                    // Nothing to pin to yet: an inline hint, not a dead-end modal.
                    <span
                      className="p-1.5 text-faint"
                      title={`Runs on whatever AI is available (your ${productName()} plan, if your subscription includes it). Add your own provider below to pin this job to a specific provider or model.`}
                    >
                      <Info className="h-4 w-4" />
                    </span>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      </section>

      <section className="rounded-xl border border-line dark:border-slate-700 bg-surface dark:bg-slate-900 p-4">
        <h2 className="text-sm font-semibold text-content dark:text-mortar-100 mb-3">
          This month
        </h2>
        {summaryQ.data?.items.length === 0 ? (
          <p className="text-sm text-faint">No AI calls yet this month.</p>
        ) : (
          <>
            <MonthTotals items={summaryQ.data?.items ?? []} />
            <div className="mt-3 divide-y divide-line dark:divide-slate-700">
              {summaryQ.data?.items.map((s) => (
                <div
                  key={`${s.capability}:${s.provider_id}`}
                  className="flex items-center justify-between gap-3 py-2"
                >
                  <div className="min-w-0">
                    <div className="text-sm text-content dark:text-mortar-100 truncate">
                      {capabilityLabel(s.capability)}
                    </div>
                    <div className="text-[11px] text-faint">{s.provider_id}</div>
                  </div>
                  <div className="text-xs text-muted text-right shrink-0">
                    <div>
                      {s.calls} call{Number(s.calls) === 1 ? "" : "s"}
                      {Number(s.cached_calls) > 0 && (
                        <span className="text-faint"> · {s.cached_calls} cached</span>
                      )}
                      {Number(s.failed) > 0 && (
                        <span className="text-ember-500"> · {s.failed} failed</span>
                      )}
                    </div>
                    {promptCacheWords(s.input_tokens, s.cache_read_tokens, s.cache_write_tokens) && (
                      <div className="text-faint" data-prompt-cache>
                        {promptCacheWords(s.input_tokens, s.cache_read_tokens, s.cache_write_tokens)}
                      </div>
                    )}
                    <div className="text-faint">
                      {formatStoredMoney(Number(s.total_cost_cents ?? 0), "cents")}
                    </div>
                  </div>
                </div>
              ))}
            </div>
          </>
        )}
        <HowCobbDid counts={summaryQ.data?.cobb} />
      </section>

      <section className="rounded-xl border border-line dark:border-slate-700 bg-surface dark:bg-slate-900 p-4">
        <h2 className="text-sm font-semibold text-content dark:text-mortar-100 mb-2">
          Recent calls
        </h2>
        <div className={"text-xs font-mono space-y-1 overflow-x-auto " + FEED_SCROLL}>
          {callsQ.data?.items.length === 0 && (
            <div className="text-sm text-muted">No calls yet.</div>
          )}
          {callsQ.data?.items.map((c) => (
            <div key={c.id} className="flex gap-3 items-center">
              <span className={c.ok ? "text-emerald-600" : "text-red-600"}>
                {c.ok ? "ok" : "err"}
              </span>
              {c.cached && <span className="text-blue-500">cached</span>}
              <span className="font-medium">{c.capability}</span>
              <span className="text-muted">{c.provider_id}</span>
              <span className="text-muted"><AiCallModel model={c.model} served={c.served_model} /></span>
              {promptCacheWords(c.input_tokens, c.cache_read_tokens, c.cache_write_tokens) && (
                <span className="text-faint" data-prompt-cache>{promptCacheWords(c.input_tokens, c.cache_read_tokens, c.cache_write_tokens)}</span>
              )}
              <span className="text-faint">
                {c.cost_cents !== null ? formatStoredMoney(c.cost_cents, "cents") : c.ok && !c.cached ? "price unknown" : "—"} ·{" "}
                {c.duration_ms ?? "—"}ms
              </span>
              <span className="text-faint">
                {new Date(c.invoked_at).toLocaleString()}
              </span>
              {c.error && <span className="text-red-500 truncate">{c.error}</span>}
            </div>
          ))}
        </div>
      </section>

      {adding && catalogueQ.data && (
        <ProviderAddModal
          catalogue={catalogueQ.data.items}
          onClose={() => setAdding(false)}
        />
      )}
      {editing && defByPid.get(editing.provider_id) && (
        <ProviderEditModal
          provider={editing}
          catalogue={catalogueQ.data?.items ?? []}
          def={defByPid.get(editing.provider_id)!}
          onClose={() => setEditing(null)}
        />
      )}
      {editingCapability && (
        <CapabilityDefaultModal
          capability={editingCapability}
          providers={providersQ.data?.items ?? []}
          catalogue={catalogueQ.data?.items ?? []}
          connections={sharesQ.data?.items ?? []}
          existing={capDefaultsByCapability.get(editingCapability) ?? null}
          onClose={() => setEditingCapability(null)}
        />
      )}

      <AiActivitySection slug={activeSlug} />
    </div>
    </>
  );
}

/** How a job pinned to a connection names it: yours by its own name, somebody
 *  else's as theirs (its name is private to them). */
function pinnedConnectionName(credentialId: string, offers: WorkspaceAiOffer[]): string {
  const o = offers.find((x) => x.credential_id === credentialId);
  if (!o) return "a connection no longer here";
  return o.is_own ? o.label : `shared by ${o.offered_by_name}`;
}

function ProviderRow({
  provider,
  def,
  onEdit,
}: {
  provider: AiProvider;
  def: AiProviderDef | null;
  onEdit: () => void;
}) {
  const { activeSlug } = useActiveOrg();
  const qc = useQueryClient();
  const toast = useToast();
  const confirm = useConfirm();

  const delM = useMutation({
    mutationFn: () => api.deleteAiProvider(activeSlug, provider.id),
    onSuccess: () => {
      toast.success("Provider removed.");
      void qc.invalidateQueries({ queryKey: aiAvailabilityKeys.providers(activeSlug) });
      void qc.invalidateQueries({ queryKey: aiAvailabilityKeys.capabilityDefaults(activeSlug) });
    },
    onError: (e) => toast.error(errorSentence(e)),
  });
  const toggleM = useMutation({
    mutationFn: () =>
      api.updateAiProvider(activeSlug, provider.id, { enabled: !provider.enabled }),
    onSuccess: () => {
      toast.success(provider.enabled ? "Disabled." : "Enabled.");
      void qc.invalidateQueries({ queryKey: aiAvailabilityKeys.providers(activeSlug) });
    },
    onError: (e) => toast.error(errorSentence(e)),
  });

  return (
    <div className="border rounded p-3 dark:border-slate-700">
      <div className="flex items-center justify-between">
        <div className="min-w-0">
          <div className="font-medium truncate flex items-center gap-2">
            <span className="truncate">{provider.label}</span>
            <VerificationBadge verification={provider.verification} />
          </div>
          <div className="text-xs text-muted">
            {def?.label ?? provider.provider_id}
            {!provider.enabled && (
              <span className="ml-2 text-amber-600">disabled</span>
            )}
            {provider.monthly_budget_cents !== null && (
              <span className="ml-2">
                {provider.spent_this_month_cents !== undefined ? `${formatStoredMoney(provider.spent_this_month_cents, "cents")} of ` : "budget: "}
                {formatStoredMoney(provider.monthly_budget_cents, "cents")} / month
                {provider.spent_this_month_cents !== undefined && provider.spent_this_month_cents >= provider.monthly_budget_cents && (
                  <span className="ml-1 text-amber-600 dark:text-amber-400">reached: paused until the 1st</span>
                )}
              </span>
            )}
          </div>
        </div>
        <div className="flex items-center gap-1">
          <TestConnectionButton test={() => api.testAiProvider(activeSlug, provider.id)} invalidate={[aiAvailabilityKeys.providers(activeSlug)]} />
          <button
            aria-label="Edit"
            type="button"
            onClick={onEdit}
            className="p-1.5 text-muted hover:text-content dark:hover:text-slate-200 rounded hover:bg-subtle dark:hover:bg-slate-800"
            title="Edit"
          >
            <Pencil className="h-4 w-4" />
          </button>
          <button
            type="button"
            onClick={() => toggleM.mutate()}
            disabled={toggleM.isPending}
            className="px-2 py-1 text-xs rounded text-content hover:bg-subtle dark:hover:bg-slate-800"
          >
            {provider.enabled ? "Disable" : "Enable"}
          </button>
          <button disabled={delM.isPending}
            aria-label="Remove"
            type="button"
            onClick={async () => {
              const ok = await confirm({
                title: "Remove provider?",
                message: `${provider.label} will be removed. Wires using its capabilities will fail until you reconfigure.`,
                confirmLabel: "Remove",
                destructive: true,
              });
              if (ok) delM.mutate();
            }}
            className="p-1.5 text-red-500 hover:text-red-600 rounded hover:bg-red-50 dark:hover:bg-red-900/40"
            title="Remove"
          >
            <Trash2 className="h-4 w-4" />
          </button>
        </div>
      </div>
    </div>
  );
}

function ProviderAddModal({
  catalogue,
  onClose,
}: {
  catalogue: AiProviderDef[];
  onClose: () => void;
}) {
  const { activeSlug } = useActiveOrg();
  const qc = useQueryClient();
  const toast = useToast();
  const [pickedId, setPickedId] = useState(catalogue[0]?.id ?? "");
  const picked = catalogue.find((c) => c.id === pickedId);
  const [label, setLabel] = useState("");
  const [creds, setCreds] = useState<Record<string, string>>({});
  const [budget, setBudget] = useState<number | null>(null);

  const confirm = useConfirm();
  // The server tests the key before the connection is presented as ready
  // (#2895). A key the provider rejects comes back as 409 key_invalid and is
  // saved only when the person says so, and then as unverified; the toast
  // reads the verdict rather than saying "added".
  const createM = useMutation({
    mutationFn: async (confirmUnverified?: boolean) =>
      api.createAiProvider(activeSlug, {
        provider_id: pickedId,
        label: label.trim() || picked?.label || pickedId,
        credentials: picked ? credentialsToSave(picked.credentials, creds) : creds,
        monthly_budget_cents: budget,
        ...(confirmUnverified ? { confirm_unverified: true } : {}),
      }),
    onSuccess: (created) => {
      void qc.invalidateQueries({ queryKey: aiAvailabilityKeys.providers(activeSlug) });
      onClose();
      // Say which it is. An additional provider arrives OFF (the server decides,
      // so this reads what came back rather than guessing) — otherwise adding
      // one silently repoints every AI call in the workspace and the toast that
      // said "added" was the only notice anybody got.
      const isOn = created.enabled !== false;
      const t = verificationToast(created.verification, "added");
      const over = created.took_over_from ?? [];
      const using = over.length ? ` It is used here from now on: ${over.join(" and ")} failed its test.` : "";
      toast[t.kind](isOn ? `${t.message}${using}` : `${t.message} It is switched off; turn it on when you want the workspace to use it.`);
    },
    onError: async (e) => {
      const refused = keyRefusedBy(e);
      if (!refused) {
        toast.error(errorSentence(e));
        return;
      }
      const anyway = await confirm(refusalDialog(refused, false, !!picked?.credentials.model));
      if (anyway) createM.mutate(true);
    },
  });

  return (
    <Modal open onClose={onClose} title="Add AI provider" size="md">
      <form
        className="space-y-3"
        onSubmit={(e) => {
          e.preventDefault();
          createM.mutate(false);
        }}
      >
        <div>
          <label className="block">
            <span className="block text-sm font-medium mb-1">Provider</span>
            <select
              value={pickedId}
              onChange={(e) => {
                setPickedId(e.target.value);
                setCreds({});
              }}
              className="w-full px-2 py-1.5 text-sm rounded border dark:border-slate-700 bg-surface dark:bg-slate-900"
            >
              {catalogue.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.label}
                </option>
              ))}
            </select>
          </label>
          {picked && (
            <div className="text-xs text-muted mt-1">
              Supports: {Object.keys(picked.capabilities).join(", ")}
            </div>
          )}
        </div>
        <label className="block">
          <span className="block text-sm font-medium mb-1">Label</span>
          <input
            value={label}
            onChange={(e) => setLabel(e.target.value)}
            placeholder={picked?.label ?? ""}
            className="w-full px-2 py-1.5 text-sm rounded border dark:border-slate-700 bg-surface dark:bg-slate-900"
          />
        </label>
        {picked?.setup && <ProviderSetupSteps setup={picked.setup} />}
        {picked &&
          <CredentialFields
            fields={picked.credentials}
            creds={creds}
            onChange={(k, v) => setCreds({ ...creds, [k]: v })}
            scope={{ kind: "workspace", slug: activeSlug }}
            providerId={picked.id}
            providers={catalogue}
            onUseFor={(owner, key) => {
              setPickedId(owner.provider_id);
              setCreds({ [owner.field]: key });
            }}
            hintFor={(k, v) => k === "transit" && v.startsWith("bridge") && <WorkspaceBridgeHint />}
          />}
        <div>
          <span className="block text-sm font-medium mb-1">
            Monthly budget USD (optional)
          </span>
          <MoneyInput value={budget} storage="cents" live onCommit={setBudget} placeholder="e.g. 10" ariaLabel="Monthly budget" className="text-sm" />
        </div>
        <div className="flex justify-end gap-2 pt-2">
          <button
            type="button"
            onClick={onClose}
            className="px-3 py-1.5 text-sm rounded text-content hover:bg-subtle dark:hover:bg-slate-800"
          >
            Cancel
          </button>
          <button
            type="submit"
            disabled={createM.isPending}
            className="px-3 py-1.5 text-sm rounded bg-cobble-600 hover:bg-cobble-700 disabled:opacity-50 text-white"
          >
            {createM.isPending ? "Saving…" : "Add"}
          </button>
        </div>
      </form>
    </Modal>
  );
}

function ProviderEditModal({
  provider,
  catalogue,
  def,
  onClose,
}: {
  provider: AiProvider;
  catalogue: AiProviderDef[];
  def: AiProviderDef;
  onClose: () => void;
}) {
  const { activeSlug } = useActiveOrg();
  const qc = useQueryClient();
  const toast = useToast();
  const [label, setLabel] = useState(provider.label);
  const [creds, setCreds] = useState<Record<string, string>>({});
  const [updateCreds, setUpdateCreds] = useState(false);
  const [budget, setBudget] = useState<number | null>(
    provider.monthly_budget_cents,
  );

  const confirm = useConfirm();
  // A replacement key is tested before it replaces anything: a rejected one
  // leaves the working key in place unless the person confirms the swap.
  const saveM = useMutation({
    mutationFn: async (confirmUnverified?: boolean) =>
      api.updateAiProvider(activeSlug, provider.id, {
        label: label.trim() || provider.label,
        credentials: updateCreds ? (def ? credentialsToSave(def.credentials, creds) : creds) : undefined,
        monthly_budget_cents: budget,
        ...(confirmUnverified ? { confirm_unverified: true } : {}),
      }),
    onSuccess: (updated) => {
      const v = updateCreds ? (updated as { verification?: ConnectionVerification } | undefined)?.verification : undefined;
      const t = updateCreds ? verificationToast(v, "updated") : { kind: "success" as const, message: "Provider updated." };
      toast[t.kind](t.message);
      void qc.invalidateQueries({ queryKey: aiAvailabilityKeys.providers(activeSlug) });
      onClose();
    },
    onError: async (e) => {
      const refused = keyRefusedBy(e);
      if (!refused) {
        toast.error(errorSentence(e));
        return;
      }
      const anyway = await confirm(refusalDialog(refused, true, !!def.credentials.model));
      if (anyway) saveM.mutate(true);
    },
  });

  return (
    <Modal open onClose={onClose} title={`Edit ${provider.label}`} size="md">
      <form
        className="space-y-3"
        onSubmit={(e) => {
          e.preventDefault();
          saveM.mutate(false);
        }}
      >
        <label className="block">
          <span className="block text-sm font-medium mb-1">Label</span>
          <input
            value={label}
            onChange={(e) => setLabel(e.target.value)}
            className="w-full px-2 py-1.5 text-sm rounded border dark:border-slate-700 bg-surface dark:bg-slate-900"
          />
        </label>
        <div>
          <span className="block text-sm font-medium mb-1">
            Monthly budget USD (blank = unlimited)
          </span>
          <MoneyInput value={budget} storage="cents" live onCommit={setBudget} ariaLabel="Monthly budget" className="text-sm" />
        </div>
        <label className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={updateCreds}
            onChange={(e) => setUpdateCreds(e.target.checked)}
          />
          Replace credentials
        </label>
        {updateCreds &&
          <CredentialFields
            fields={def.credentials}
            creds={creds}
            onChange={(k, v) => setCreds({ ...creds, [k]: v })}
            scope={{ kind: "workspace", slug: activeSlug }}
            providerId={def.id}
            providers={catalogue}
            hintFor={(k, v) => k === "transit" && v.startsWith("bridge") && <WorkspaceBridgeHint />}
          />}
        <div className="flex justify-end gap-2 pt-2">
          <button
            type="button"
            onClick={onClose}
            className="px-3 py-1.5 text-sm rounded text-content hover:bg-subtle dark:hover:bg-slate-800"
          >
            Cancel
          </button>
          <button
            type="submit"
            disabled={saveM.isPending}
            className="px-3 py-1.5 text-sm rounded bg-cobble-600 hover:bg-cobble-700 disabled:opacity-50 text-white"
          >
            {saveM.isPending ? "Saving…" : "Save"}
          </button>
        </div>
      </form>
    </Modal>
  );
}

export function CapabilityDefaultModal({
  capability,
  providers,
  catalogue,
  connections,
  existing,
  onClose,
}: {
  capability: string;
  providers: AiProvider[];
  catalogue: AiProviderDef[];
  /** Personal connections routed into this workspace. A key somebody attached
   *  here is the workspace's to spend on a job, the same as a provider it
   *  installed - it used to serve EVERY job with no say from this page. */
  connections: WorkspaceAiOffer[];
  existing: AiCapabilityDefault | null;
  onClose: () => void;
}) {
  const { activeSlug } = useActiveOrg();
  const qc = useQueryClient();
  const toast = useToast();
  // Providers that actually support this capability.
  const eligible = providers.filter((p) => {
    const def = catalogue.find((d) => d.id === p.provider_id);
    return def && (def.capabilities[capability as never] !== undefined) && (capability !== "personal-document-read" || def.locality === "local") && p.enabled;
  });
  // A routed connection this workspace has accepted. Its provider is only
  // visible for your own connections (somebody else's setup is not this
  // workspace's business), so when we cannot see it we let the server derive
  // the provider and its default model from the connection itself.
  const usable = connections.filter((c) => c.status === "approved" && (capability !== "personal-document-read" || catalogue.find((d) => d.id === c.provider_id)?.locality === "local"));
  // One value for both sources, so the select is one list and the save knows
  // which it is: "connection:<id>" or "provider:<id>".
  const [choice, setChoice] = useState(
    existing?.credential_id
      ? `connection:${existing.credential_id}`
      : `provider:${existing?.provider_id ?? eligible[0]?.provider_id ?? ""}`,
  );
  const chosenCredentialId = choice.startsWith("connection:") ? choice.slice("connection:".length) : null;
  const providerId = chosenCredentialId
    ? (usable.find((c) => c.credential_id === chosenCredentialId)?.provider_id ?? "")
    : choice.slice("provider:".length);
  const def = catalogue.find((d) => d.id === providerId);
  const curated = (def?.capabilities[capability as never] as { models: string[] } | undefined)?.models ?? [];
  // A connection that can be asked what it serves offers exactly that (a box's
  // pulled models, a bridge's sonnet/opus/haiku), the same answer the save is
  // checked against; one with a curated list keeps it.
  // Asked per job: a provider that lists its models answers with what this
  // job's rule accepts, each family's "latest" first (#5417).
  const ref: { credential_id?: string; provider_id?: string; capability: string } = chosenCredentialId
    ? { credential_id: chosenCredentialId, capability }
    : { provider_id: providerId, capability };
  const reportedKey = ["ai-reported-models", activeSlug, ref.credential_id ?? ref.provider_id ?? "", capability];
  const reportedQ = useQuery({
    queryKey: reportedKey,
    queryFn: () => api.aiReportedModels(activeSlug, ref),
    enabled: !!activeSlug && !!(ref.credential_id || ref.provider_id),
    staleTime: 60_000,
  });
  const reported = reportedQ.data?.reported ?? null;
  const supportedModels = reported ? reported.models : curated;
  const [model, setModel] = useState(existing?.model ?? supportedModels[0] ?? "");
  // The list arrives after the dialog opens: pick its first when nothing valid is chosen yet.
  useEffect(() => {
    if (reported?.ok && reported.models.length && !reported.models.includes(model)) setModel(reported.models[0]!);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reported]);
  const [refreshing, setRefreshing] = useState(false);
  const retryModels = () => {
    setRefreshing(true);
    void api
      .aiReportedModels(activeSlug, ref, true)
      .then((r) => qc.setQueryData(reportedKey, r))
      .catch(() => undefined)
      .finally(() => setRefreshing(false));
  };
  const choices = reported?.ok ? reported.choices : undefined;
  // Models this connection's calls were answered by another model for.
  const redirects = reportedQ.data?.redirects ?? undefined;

  const saveM = useMutation({
    mutationFn: () =>
      api.upsertAiCapabilityDefault(activeSlug, {
        capability,
        ...(chosenCredentialId
          ? { credential_id: chosenCredentialId }
          : { provider_id: providerId }),
        // Blank when the connection's provider is not visible here; the server
        // then uses that provider's own default model for the job.
        ...(model ? { model } : {}),
      }),
    onSuccess: () => {
      toast.success("Default saved.");
      void qc.invalidateQueries({ queryKey: aiAvailabilityKeys.capabilityDefaults(activeSlug) });
      onClose();
    },
    onError: (e) => toast.error(errorSentence(e)),
  });
  const clearM = useMutation({
    mutationFn: () => api.deleteAiCapabilityDefault(activeSlug, capability),
    onSuccess: () => {
      toast.success("Default cleared.");
      void qc.invalidateQueries({ queryKey: aiAvailabilityKeys.capabilityDefaults(activeSlug) });
      onClose();
    },
    onError: (e) => toast.error(errorSentence(e)),
  });

  const aiStatus = useAiStatus();
  const planProvided = aiStatus?.available && aiStatus.source === "managed";
  return (
    <Modal open onClose={onClose} title={`Default for ${capability}`} size="md">
      {eligible.length === 0 && usable.length === 0 ? (
        <div className="space-y-3">
          {existing ? (
            // Reachable only as a STALE pin: the provider this was pinned to is
            // gone/disabled, so the job fell back to automatic. Let them clear it.
            <>
              <div className="text-sm text-muted">
                This job was pinned to <span className="font-mono">{existing.provider_id}</span>, which isn't an enabled
                provider here anymore - so it's running on automatic. Clear the pin, or add that provider back below.
              </div>
              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={() => clearM.mutate()}
                  disabled={clearM.isPending}
                  className="px-3 py-1.5 text-sm rounded bg-cobble-600 hover:bg-cobble-700 text-white disabled:opacity-50"
                >
                  Clear pin
                </button>
                <button
                  type="button"
                  onClick={onClose}
                  className="px-3 py-1.5 text-sm rounded text-content hover:bg-subtle dark:hover:bg-slate-800"
                >
                  Close
                </button>
              </div>
            </>
          ) : (
            <>
              <div className="text-sm text-muted">
                {planProvided
                  ? `This job runs on your ${productName()} plan's AI (automatic). To pin it to a specific provider or model, add your own key first.`
                  : "No enabled provider supports this capability yet. Add a provider first."}
              </div>
              <button
                type="button"
                onClick={onClose}
                className="px-3 py-1.5 text-sm rounded text-content hover:bg-subtle dark:hover:bg-slate-800"
              >
                Close
              </button>
            </>
          )}
        </div>
      ) : (
        <form
          className="space-y-3"
          onSubmit={(e) => {
            e.preventDefault();
            saveM.mutate();
          }}
        >
          <label className="block">
            <span className="block text-sm font-medium mb-1">Provider</span>
            <select
              value={choice}
              onChange={(e) => {
                const v = e.target.value;
                setChoice(v);
                const credId = v.startsWith("connection:") ? v.slice("connection:".length) : null;
                const pid = credId
                  ? (usable.find((c) => c.credential_id === credId)?.provider_id ?? "")
                  : v.slice("provider:".length);
                const nextDef = catalogue.find((d) => d.id === pid);
                const next = (nextDef?.capabilities[capability as never] as { models: string[] } | undefined)?.models ?? [];
                setModel(next[0] ?? "");
              }}
              className="w-full px-2 py-1.5 text-sm rounded border dark:border-slate-700 bg-surface dark:bg-slate-900"
            >
              {eligible.length > 0 && (
                <optgroup label="This workspace's providers">
                  {eligible.map((p) => (
                    <option key={p.id} value={`provider:${p.provider_id}`}>
                      {p.label}
                    </option>
                  ))}
                </optgroup>
              )}
              {usable.length > 0 && (
                <optgroup label="Connections routed here">
                  {usable.map((c) => (
                    <option key={c.credential_id} value={`connection:${c.credential_id}`}>
                      {c.is_own ? c.label || c.provider_id : `${c.offered_by_name}'s AI`}
                    </option>
                  ))}
                </optgroup>
              )}
            </select>
          </label>
          <div>
            <div className="mb-1 flex items-baseline justify-between gap-2">
              <span className="block text-sm font-medium">Model</span>
              {reported && (
                <button type="button" onClick={retryModels} disabled={refreshing} className="text-xs text-muted underline hover:text-content disabled:opacity-50" data-refresh-models>
                  {refreshing ? "Refreshing…" : "Refresh models"}
                </button>
              )}
            </div>
            {reported && !reported.ok && (
              <div className="mb-1 text-xs text-muted" title={reported.error} data-models-unlisted>
                Couldn't list models. Refresh to ask again.
              </div>
            )}
            {reported?.ok && reported.fallback && (
              <div className="mb-1 text-xs text-muted" title={reported.fallback} data-models-fallback>
                Couldn't ask for the current list, so these are the usual models.
              </div>
            )}
            <select
              aria-label="Model"
              value={model}
              onChange={(e) => setModel(e.target.value)}
              disabled={supportedModels.length === 0}
              className={`w-full px-2 py-1.5 text-sm rounded border dark:border-slate-700 bg-surface dark:bg-slate-900 ${choices ? "" : "font-mono"}`}
            >
              {choices ? (
                <ModelChoiceOptions choices={choices} />
              ) : (
                supportedModels.map((m) => {
                  const base = def?.modelNotes?.[m] ? `${def.modelNotes[m]!.label}${def.modelNotes[m]!.note ? ` - ${def.modelNotes[m]!.note}` : ""}` : m;
                  const to = redirects?.[m];
                  return (
                    <option key={m} value={m} data-redirects-to={to}>
                      {to ? redirectNote(base, to) : base}
                    </option>
                  );
                })
              )}
            </select>
            {redirects?.[model] && (
              <div className="mt-1 text-xs text-muted" data-model-redirect>
                The provider answers {model} with {redirects[model]}.
              </div>
            )}
          </div>
          <div className="flex justify-end gap-2 pt-2">
            {existing && (
              <button
                type="button"
                onClick={() => clearM.mutate()}
                disabled={clearM.isPending}
                className="px-3 py-1.5 text-sm rounded text-amber-600 hover:bg-amber-50 dark:hover:bg-amber-900/40 mr-auto"
              >
                Clear default
              </button>
            )}
            <button
              type="button"
              onClick={onClose}
              className="px-3 py-1.5 text-sm rounded text-content hover:bg-subtle dark:hover:bg-slate-800"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={saveM.isPending}
              className="px-3 py-1.5 text-sm rounded bg-cobble-600 hover:bg-cobble-700 disabled:opacity-50 text-white"
            >
              {saveM.isPending ? "Saving…" : "Save"}
            </button>
          </div>
        </form>
      )}
    </Modal>
  );
}

/** Is AI usable in this workspace, according to the server? Rendered at the top
 *  of the AI page so the page's own headline can never disagree with what the
 *  scan / match / build surfaces tell the same user. `reason` distinguishes an
 *  operator kill-switch and an entitlement problem from "nothing set up", which
 *  matters because only the last one is fixable on this page. */
function AiAvailabilityBanner({ onAdd }: { onAdd?: () => void }) {
  const { activeSlug, activeOrg } = useActiveOrg();
  const qc = useQueryClient();
  const toast = useToast();
  const status = useAiStatus();
  const canEdit = roleSatisfies(activeOrg?.role, ["owner", "admin"]);
  const settingsQ = useQuery({
    queryKey: ["ai-settings", activeSlug],
    queryFn: () => api.getAiSettings(activeSlug),
    enabled: !!activeSlug,
  });
  const disabled = settingsQ.data?.ai_disabled ?? false;
  const toggle = useMutation({
    mutationFn: (next: boolean) => api.updateAiSettings(activeSlug, { ai_disabled: next }),
    onSuccess: (r) => {
      toast.success(r.ai_disabled ? "AI turned off for this workspace." : "AI turned back on for this workspace.");
      void qc.invalidateQueries({ queryKey: ["ai-settings", activeSlug] });
      void qc.invalidateQueries({ queryKey: aiAvailabilityKeys.status(activeSlug) });
    },
    onError: (e) => toast.error(errorSentence(e)),
  });
  if (!status) return null;

  // Explain WHERE an "on" workspace's AI comes from, so "on" next to
  // "Nothing connected yet" below stops being a contradiction.
  const sourceNote =
    status.source === "managed"
      ? ` It's provided by your ${productName()} plan - add your own key below only if you want a specific provider or to track spend.`
      : status.source === "personal"
        ? " It's running on your own personal connection."
        : status.source === "workspace"
          ? " It's using a key this workspace added."
          : "";
  const offReason =
    status.reason === "workspace_disabled"
      ? "You turned AI off for this workspace. A member's own personal connection would still work here."
      : status.reason === "operator_disabled"
        ? "An operator has turned AI off for this whole server."
        : status.reason === "not_entitled"
          ? `${NO_AI_HERE}.`
          : status.reason === "switched_off"
            ? `${status.connection ?? "An AI"} is connected and switched off. Press Enable beside it below to use it.`
          : status.reason === "not_shared"
            ? `AI here is ${status.kept_by ?? "someone else"}'s own connection, and answers only their calls. They can share it with the workspace from their account, or you can connect your own.`
          : "Everything else still works: scanning files things by keyword, and nothing " +
            "else in the workspace depends on AI. Connecting a model adds identifying an " +
            "item from a photo, chat, and the app builder. Add a key for the whole " +
            "workspace below, or share a personal connection from your account.";
  // When it's off but AI WOULD work if re-enabled (the plan or a connected
  // workspace key would serve it), say so plainly so the switch reads as a
  // choice, not a dead end.
  const enableHint =
    status.reason === "workspace_disabled" && status.source === "managed"
      ? `AI is available from your ${productName()} plan - turn the switch below on to use it across this workspace.`
      : status.reason === "workspace_disabled" && status.source === "workspace"
        ? "A provider is connected for this workspace - turn the switch below on to use it."
        : null;

  return (
    <div className="space-y-2">
      {status.available ? (
        <div className="flex items-center gap-2 rounded-xl border border-moss-200 dark:border-moss-800/60 bg-moss-50 dark:bg-moss-950/30 px-4 py-2.5">
          <span className="w-1.5 h-1.5 rounded-full bg-moss-500 shrink-0" />
          <span className="text-sm text-content dark:text-mortar-100">AI is on in this workspace.{sourceNote}</span>
        </div>
      ) : (
        <div className="rounded-xl border border-amber-300 dark:border-amber-700/60 bg-amber-50 dark:bg-amber-950/30 px-4 py-2.5">
          <div className="text-sm font-medium text-content dark:text-mortar-100">AI is off in this workspace.</div>
          <p className="text-xs text-muted dark:text-mortar-200 mt-0.5">{offReason}</p>
          {enableHint && (
            <p className="text-xs font-medium text-content dark:text-mortar-100 mt-1.5 flex items-start gap-1.5">
              <Sparkles className="h-3.5 w-3.5 text-amber-500 shrink-0 mt-0.5" />
              {enableHint}
            </p>
          )}
          {/* The door, in the place that just said the room is empty. "Add a key below"
              asked someone to go looking for a form further down a long page. */}
          {canEdit && onAdd && status.reason !== "operator_disabled" && !enableHint && (
            <button
              type="button"
              onClick={onAdd}
              className="mt-2 inline-flex items-center gap-1.5 rounded-lg border border-line dark:border-slate-600
                         bg-surface dark:bg-slate-900 px-3 py-1.5 text-xs font-medium
                         hover:border-accent transition"
            >
              <Plus className="h-3.5 w-3.5" /> Connect a model
              {/* Not "the first option is free": that points at a position in a list the
                  reader cannot see yet, so it is a note about UI ordering rather than a
                  reason to click. */}
              <span className="text-muted font-normal">free tier available</span>
            </button>
          )}
        </div>
      )}

      {canEdit && status.reason !== "operator_disabled" && (
        <label className="flex items-start gap-3 rounded-xl border border-line dark:border-slate-700 bg-surface dark:bg-slate-900 px-4 py-2.5 cursor-pointer">
          <input
            type="checkbox"
            checked={!disabled}
            disabled={toggle.isPending || settingsQ.isLoading}
            onChange={(e) => toggle.mutate(!e.target.checked)}
            className="mt-0.5 h-4 w-4 accent-cobble-600 shrink-0"
          />
          <span className="min-w-0">
            <span className="text-sm text-content dark:text-mortar-100">Use AI in this workspace</span>
            <span className="block text-xs text-faint dark:text-slate-400">
              On, this workspace uses whatever AI is available - your {productName()} plan's, or a key you add below. Off,
              {productName()} runs in basic mode here and makes no AI calls on the workspace's behalf. Either way, a member who connects
              their OWN personal key can still use it here.
            </span>
          </span>
        </label>
      )}
    </div>
  );
}

/** Capability ids are machine names ("classify-image"). Show a human label with
 *  the id underneath, so the page reads as English while staying greppable. */

/** Month totals as three plain numbers. The per-capability rows below answer
 *  "where did it go"; this answers "how much", which is the first question. */
function MonthTotals({
  items,
}: {
  items: Array<{ calls: number | string; failed: number | string; total_cost_cents?: number | string | null }>;
}) {
  const n = (v: unknown) => Number(v ?? 0);
  const calls = items.reduce((a, s) => a + n(s.calls), 0);
  const failed = items.reduce((a, s) => a + n(s.failed), 0);
  const cost = toCents(items.reduce((a, s) => a + n(s.total_cost_cents), 0));
  const Tile = ({ label, value, tone }: { label: string; value: string; tone?: string }) => (
    <div className="flex-1 min-w-[7rem] rounded-lg bg-subtle dark:bg-slate-800/60 px-3 py-2">
      <div className={"text-lg font-semibold " + (tone ?? "text-content dark:text-mortar-100")}>
        {value}
      </div>
      <div className="text-[10px] uppercase tracking-widest text-faint">{label}</div>
    </div>
  );
  return (
    <div className="flex flex-wrap gap-2">
      <Tile label="calls" value={String(calls)} />
      <Tile label="spent" value={formatMoney(cost)} />
      <Tile
        label="failed"
        value={String(failed)}
        tone={failed > 0 ? "text-ember-500" : undefined}
      />
    </div>
  );
}

/** Personal connections routed INTO this workspace.
 *
 *  A workspace's AI very often comes from here rather than from a key the
 *  workspace owns: someone sets up their own provider (or a local-AI edge
 *  bridge) under their account and shares it in. This page had no idea those
 *  existed, so it rendered "No AI providers configured" on a workspace whose
 *  AI was working fine — the exact contradiction that surfaced this.
 *
 *  It also carries the owner's controls for WHICH shared AI is active and for
 *  turning sharing off. Those briefly had no home at all: they used to live on
 *  the /configuration hub and were dropped in the sections revamp, leaving a
 *  workspace with two approved AIs no way to switch between them. They belong
 *  here, with the rest of the AI setup, rather than on a hub. */
/** Everything that can power AI in this workspace, in ONE list: keys the
 *  workspace owns AND personal connections routed in. Each row says where it
 *  came from and whether it is the one currently serving calls.
 *
 *  Keeping them apart made the reader assemble the picture themselves, and the
 *  split is what let this page announce "No AI providers configured" while a
 *  shared connection was answering every call. */
function ConnectionsSection({
  slug,
  providers,
  defByPid,
  onAdd,
  onEdit,
}: {
  slug: string;
  providers: AiProvider[];
  defByPid: Map<string, AiProviderDef>;
  onAdd: () => void;
  onEdit: (p: AiProvider) => void;
}) {
  const shares = useQuery({
    queryKey: aiAvailabilityKeys.shares(slug),
    queryFn: () => api.listAiShares(slug),
    enabled: !!slug,
  });
  const shared = shares.data?.items ?? [];
  const empty = providers.length === 0 && shared.length === 0;
  const aiStatus = useAiStatus();
  const planProvided = empty && aiStatus?.available && aiStatus.source === "managed";

  return (
    <section className="rounded-xl border border-line dark:border-slate-700 bg-surface dark:bg-slate-900 p-4">
      <div className="flex items-start justify-between gap-3 mb-3">
        <div className="min-w-0">
          <h2 className="text-sm font-semibold text-content dark:text-mortar-100">
            Connections
          </h2>
          <p className="text-xs text-faint mt-0.5">
            Everything that can answer an AI call here, whether this workspace
            owns it or someone shared it in.
          </p>
        </div>
        <button
          type="button"
          onClick={onAdd}
          className="inline-flex items-center gap-1 px-3 py-1.5 text-sm rounded bg-cobble-600 hover:bg-cobble-700 text-white shrink-0"
        >
          <Plus className="h-4 w-4" /> Add provider
        </button>
      </div>

      {empty ? (
        <p className="text-sm text-faint">
          {planProvided ? (
            <>
              AI here is provided by your {productName()} plan - nothing to connect. Add a key this workspace owns to use a
              specific provider or track spend, or set up a personal connection at{" "}
              <Link to="/me/connections" className="text-accent hover:underline">
                your account
              </Link>{" "}
              and route it here.
            </>
          ) : (
            <>
              Nothing connected yet. Add a key this workspace owns, or set up a personal connection at{" "}
              <Link to="/me/connections" className="text-accent hover:underline">
                your account
              </Link>{" "}
              and route it here.
            </>
          )}
        </p>
      ) : (
        <div className="space-y-2">
          {providers.map((p) => (
            <ProviderRow
              key={p.id}
              provider={p}
              def={defByPid.get(p.provider_id) ?? null}
              onEdit={() => onEdit(p)}
            />
          ))}
          <SharedAiRows slug={slug} items={shared} />
          <MyUnusedConnections />
        </div>
      )}
      {empty && <MyUnusedConnections />}
    </section>
  );
}

/** Your own AI connections that this workspace is not using yet, each with the
 *  two things you can do about it from here. See lib/unused-connections.ts for
 *  why this lives on the workspace page and not only on /me/connections. */
function MyUnusedConnections() {
  const { activeOrg } = useActiveOrg();
  const orgId = activeOrg?.id ?? "";
  const toast = useToast();
  const mine = useQuery({
    queryKey: aiAvailabilityKeys.connections(),
    queryFn: () => api.listConnections(),
  });
  const unused = orgId ? connectionsNotUsedIn(orgId, mine.data?.items ?? []) : [];
  const route = useMutation({
    mutationFn: ({ c, mode }: { c: UserConnection; mode: ConnRoute["mode"] }) =>
      api.updateConnection(c.id, { provider_id: c.provider_id, routes: routesWith(c.routes, orgId, mode) }),
    onSuccess: (_r, { c, mode }) => {
      toast.success(
        mode === "my-calls"
          ? `${c.label || c.provider_id} now answers your own calls here.`
          : `${c.label || c.provider_id} is shared with this workspace.`,
      );
      // The connection, the shares, the model pill and Cobb's availability
      // all refresh from the write itself (api.ts subscribeAiAvailability).
    },
    onError: (e) => toast.error(errorSentence(e, "Couldn't route that connection.")),
  });
  if (unused.length === 0) return null;
  return (
    <div className="mt-3 pt-3 border-t border-line dark:border-slate-700">
      <div className="text-[11px] uppercase tracking-wide text-faint mb-1.5">Your connections not used here</div>
      <ul className="space-y-1.5">
        {unused.map((c) => (
          <li key={c.id} className="flex items-center justify-between gap-3 text-sm">
            <span className="min-w-0 truncate text-content dark:text-mortar-100">
              {c.label || c.provider_id} <span className="text-faint text-xs">{c.provider_id}</span>
            </span>
            <span className="shrink-0 inline-flex gap-1.5">
              <button
                type="button"
                disabled={route.isPending}
                onClick={() => route.mutate({ c, mode: "my-calls" })}
                title="Only your own work in this workspace uses it."
                className="rounded-md border border-line dark:border-slate-600 px-2 py-0.5 text-xs text-content dark:text-mortar-200 hover:border-cobble-400 disabled:opacity-50"
              >
                Use here
              </button>
              <button
                type="button"
                disabled={route.isPending}
                onClick={() => route.mutate({ c, mode: "workspace-default" })}
                title="Offer it to everyone in this workspace. As the owner, that takes effect at once; otherwise the owner approves."
                className="rounded-md bg-cobble-600 hover:bg-cobble-500 text-white px-2 py-0.5 text-xs disabled:opacity-50"
              >
                Share
              </button>
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** The shared-personal-connection rows of the Connections list, plus the
 *  owner's controls for which one is active. */
function SharedAiRows({ slug, items }: { slug: string; items: WorkspaceAiOffer[] }) {
  const qc = useQueryClient();
  const toast = useToast();
  const { activeOrg } = useActiveOrg();
  const isOwner = activeOrg?.role === "owner";

  const approved = items.filter((i) => i.status === "approved");
  const pending = items.filter((i) => i.status === "pending");

  const onItems = (r: { items: WorkspaceAiOffer[] }) => {
    qc.setQueryData(aiAvailabilityKeys.shares(slug), r);
    void qc.invalidateQueries({ queryKey: aiAvailabilityKeys.all() });
  };
  const activate = useMutation({
    mutationFn: (cid: string | null) => api.setActiveAiShare(slug, cid),
    onSuccess: onItems,
    onError: (e) => toast.error(errorSentence(e)),
  });
  const approve = useMutation({
    mutationFn: (cid: string) => api.approveAiShare(slug, cid),
    onSuccess: (r) => {
      onItems(r);
      toast.success("Approved - this AI now powers the workspace.");
    },
    onError: (e) => toast.error(errorSentence(e)),
  });
  const reject = useMutation({
    mutationFn: (cid: string) => api.rejectAiShare(slug, cid),
    onSuccess: (r) => {
      onItems(r);
      toast.success("Offer declined.");
    },
    onError: (e) => toast.error(errorSentence(e)),
  });

  if (items.length === 0) return null;

  return (
    <>
      {pending.length > 0 && (
        <div className="space-y-2">
          {pending.map((o) => (
            <div
              key={o.credential_id}
              className="flex items-center gap-2 rounded-lg border border-amber-300 dark:border-amber-700/60 bg-amber-50 dark:bg-amber-950/30 px-3 py-2"
            >
              <div className="flex-1 min-w-0 text-sm">
                <span className="text-content dark:text-mortar-100">
                  {o.offered_by_name}
                </span>
                <span className="text-faint"> wants to share their AI here</span>
              </div>
              {isOwner ? (
                <>
                  <button
                    type="button"
                    disabled={approve.isPending}
                    onClick={() => approve.mutate(o.credential_id)}
                    className="shrink-0 rounded bg-cobble-600 hover:bg-cobble-700 text-white text-xs font-medium px-2.5 py-1 disabled:opacity-50"
                  >
                    Approve
                  </button>
                  <button
                    type="button"
                    disabled={reject.isPending}
                    onClick={() => reject.mutate(o.credential_id)}
                    className="shrink-0 rounded border border-line dark:border-slate-600 text-muted hover:text-ember-500 text-xs font-medium px-2.5 py-1"
                  >
                    Decline
                  </button>
                </>
              ) : (
                <span className="text-xs text-faint shrink-0">waiting for the owner</span>
              )}
            </div>
          ))}
        </div>
      )}

      {/* Same card shape as a workspace-owned provider row, so the list reads
          as one list. The only difference is the source line and, when there is
          more than one to choose from, the radio. */}
      {approved.map((o) => (
        <div
          key={o.credential_id}
          className="flex items-center gap-2.5 rounded-lg border border-line dark:border-slate-700 px-3 py-2.5"
        >
          <div className="min-w-0 flex-1">
            <div className="text-sm text-content dark:text-mortar-100 truncate">
              {o.is_own ? o.label || o.provider_id : `${o.offered_by_name}'s AI`}
            </div>
            <div className="text-[11px] text-faint truncate">
              {o.provider_id} ·{" "}
              {o.is_own ? "your personal connection" : `shared by ${o.offered_by_name}`}
            </div>
          </div>
          {o.active ? (
            <span className="shrink-0 inline-flex items-center gap-1.5 text-xs text-moss-600 dark:text-moss-300">
              <span className="w-1.5 h-1.5 rounded-full bg-moss-500" />
              in use
            </span>
          ) : isOwner ? (
            // Every standing-by row an owner sees carries its own way to start
            // using it. This used to be a radio that only rendered when there
            // were TWO or more approved, so a workspace with exactly one
            // approved-but-idle connection showed "standing by" and offered no
            // control at all - the state a person is in when they ask why their
            // AI is not connected.
            <button
              type="button"
              disabled={activate.isPending}
              onClick={() => activate.mutate(o.credential_id)}
              className="shrink-0 rounded border border-line dark:border-slate-600 text-xs font-medium px-2.5 py-1 text-muted hover:text-cobble-600 hover:border-cobble-500 disabled:opacity-50"
            >
              Use here
            </button>
          ) : (
            <span className="shrink-0 text-xs text-faint">standing by</span>
          )}
        </div>
      ))}

      {isOwner && approved.some((o) => o.active) && (
        <button disabled={activate.isPending}
          type="button"
          onClick={() => activate.mutate(null)}
          className="text-[11px] text-faint hover:text-ember-500"
        >
          Stop using shared connections in this workspace
        </button>
      )}
    </>
  );
}

// ── AI activity — your own AI calls (prompts + responses); owners/admins can
// toggle to the whole workspace. Full text in the detail modal. ──
function AiActivitySection({ slug }: { slug: string }) {
  const [scope, setScope] = useState<"mine" | "workspace">("mine");
  const [detail, setDetail] = useState<AiActivityItem | null>(null);
  const q = useQuery({
    queryKey: ["ai-activity", slug, scope],
    queryFn: () => api.aiActivity(slug, scope, 100),
    enabled: !!slug,
  });
  const items = q.data?.items ?? [];

  return (
    <section className="space-y-3">
      <div className="flex items-center justify-between flex-wrap gap-2">
        <h2 className="text-sm font-semibold text-content dark:text-mortar-100">AI activity</h2>
        <SegmentedChoice
          label="Whose AI calls"
          value={scope}
          onChange={setScope}
          options={[
            { value: "mine", label: "My calls" },
            { value: "workspace", label: "Whole workspace" },
          ]}
        />
      </div>
      <p className="text-xs text-faint dark:text-slate-500">
        Every AI call you made - the chat, Build, scan, summaries - with the full prompt + response. {scope === "workspace" ? "Showing everyone's (owner/admin)." : "Showing yours."}
      </p>
      <div className={"rounded-xl border border-line dark:border-slate-700 overflow-hidden " + FEED_SCROLL_INNER}>
        <table className="w-full text-xs">
          <thead>
            <tr className="border-b border-line dark:border-slate-700 bg-subtle/60 dark:bg-slate-800/40 text-left">
              {["When", "Capability", "AI", "Model", "Tokens", "Source", ""].map((h) => (
                <th key={h} className="px-3 py-1.5 text-[10px] uppercase text-muted tracking-wider whitespace-nowrap">{h}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {items.map((c) => (
              <tr key={c.id} className="border-b border-line dark:border-slate-800 last:border-0 hover:bg-subtle/40 dark:hover:bg-slate-800/30 cursor-pointer" onClick={() => setDetail(c)}>
                <td className="px-3 py-1.5 text-muted whitespace-nowrap">{new Date(c.invoked_at).toLocaleString()}</td>
                <td className="px-3 py-1.5"><span className="font-mono text-[11px]">{c.capability}</span></td>
                {/* Which connection, by the name somebody gave it; the kind
                    of provider rides as the hover. */}
                <td className="px-3 py-1.5 text-muted whitespace-nowrap" title={c.provider_id}>{c.provider_label || c.provider_id}</td>
                <td className="px-3 py-1.5 text-muted whitespace-nowrap"><AiCallModel model={c.model} served={c.served_model} /></td>
                <td className="px-3 py-1.5 text-muted whitespace-nowrap">{(c.input_tokens ?? 0) + (c.output_tokens ?? 0) || "—"}</td>
                <td className="px-3 py-1.5 text-faint whitespace-nowrap">{c.cached ? "cache" : c.source_kind ?? "—"}{c.ok ? "" : " ⚠"}</td>
                <td className="px-3 py-1.5 text-right text-accent">view</td>
              </tr>
            ))}
            {items.length === 0 && (
              <tr><td colSpan={7} className="px-3 py-4 text-center text-faint italic">{q.isLoading ? "Loading…" : "No AI calls yet."}</td></tr>
            )}
          </tbody>
        </table>
      </div>
      {detail && <AiActivityDetail slug={slug} item={detail} onClose={() => setDetail(null)} />}
    </section>
  );
}

function AiActivityDetail({ slug, item, onClose }: { slug: string; item: AiActivityItem; onClose: () => void }) {
  const q = useQuery({ queryKey: ["ai-activity-detail", slug, item.id], queryFn: () => api.aiActivityDetail(slug, item.id) });
  const d = q.data;
  const usage = usageLine(item);
  return (
    <Modal open onClose={onClose} title={`AI call · ${item.capability}`} size="lg">
      <div className="space-y-3 text-sm">
        <div className="text-xs text-muted" title={usage.title}>
          {item.provider_label || item.provider_id} · <AiCallModel model={item.model} served={item.served_model} /> · {new Date(item.invoked_at).toLocaleString()} · {usage.text}
        </div>
        {!d ? (
          <div className="text-faint text-xs">Loading full text…</div>
        ) : (
          <>
            <PayloadView label="Prompt" raw={d.input_full} emptyText="(purged or none)" />
            <PayloadView
              label="Response"
              raw={d.output_full ?? (d.error ? `Error: ${d.error}` : null)}
              emptyText="(purged or none)"
            />
          </>
        )}
      </div>
    </Modal>
  );
}

/** Live workspace-bridge status under the bridge-transit choice: is there a
 *  bridge connected for this workspace right now? Links to the pane of glass. */
function WorkspaceBridgeHint() {
  const { activeSlug } = useActiveOrg();
  const status = useQuery({
    queryKey: ["edge-status", activeSlug],
    queryFn: () => api.getEdgeStatus(activeSlug ?? ""),
    enabled: !!activeSlug,
    refetchInterval: 5000,
  });
  const agents = status.data?.agents ?? [];
  const stale = status.data?.stale_after_ms ?? 60_000;
  const live = agents.filter((a) => a.last_seen_ms < stale);
  const on = live.length > 0;
  return (
    <div className={"flex items-center gap-2 text-[11px] mt-1 rounded border p-1.5 " + (on ? "border-moss-500/40 bg-moss-50 dark:bg-moss-950/30 text-moss-700 dark:text-moss-300" : "border-amber-500/40 bg-amber-50 dark:bg-amber-950/20 text-amber-700 dark:text-amber-400")}>
      <span className={"w-1.5 h-1.5 rounded-full shrink-0 " + (on ? "bg-moss-500" : "bg-amber-500 animate-pulse")} />
      <span className="flex-1">
        {on
          ? `${live.length === 1 ? "Your workspace bridge is" : `${live.length} workspace bridges are`} connected. Calls route through it to your LAN.`
          : "No workspace bridge is connected. Calls will fail until one dials in."}{" "}
        <Link to="/configuration/edge" className="underline">Edge bridges</Link>
      </span>
    </div>
  );
}

// ── Auto-pick photos ────────────────────────────────────────────────────────
// The workspace switch for AI-picking a scanned item's catalog photo on every
// enriched scan, rather than only when someone presses ✨ Pick best on the item.
//
// It also lives as a chip in the scan inbox header, which is where you are when
// you think about photos — but a chip in a busy toolbar is not where anyone
// LOOKS for "the global AI switch" (someone went hunting for it and had to ask). A
// setting that spends AI belongs on the AI page too, next to the connections
// that pay for it.
function AutoPickPhotosSection({ slug, canEdit }: { slug: string; canEdit: boolean }) {
  const qc = useQueryClient();
  const toast = useToast();
  const cfg = useQuery({
    queryKey: ["scan-photo-rank-config", slug],
    queryFn: () => api.getScanPhotoRankConfig(slug),
    enabled: !!slug && canEdit,
    staleTime: 60_000,
  });
  const save = useMutation({
    mutationFn: (enabled: boolean) => api.setScanPhotoRankConfig(slug, enabled),
    onSuccess: (r) => {
      toast.success(
        r.enabled
          ? "Catalog photos will be AI-picked on every scan"
          : "Back to picking photos only when you press Pick best",
      );
      void qc.invalidateQueries({ queryKey: ["scan-photo-rank-config", slug] });
    },
    onError: (e) => toast.error(errorSentence(e, "Couldn't save that")),
  });
  // Pictures for records made without one (#3818): off until the workspace
  // turns it on (#7447, an update never opts anyone in); then suggested, or
  // the top match put on the record. No AI either way.
  const suggestCfg = useQuery({
    queryKey: ["photo-suggest-config", slug],
    queryFn: () => api.photoSuggestConfig(slug),
    enabled: !!slug && canEdit,
    staleTime: 60_000,
  });
  const saveSuggest = useMutation({
    mutationFn: (patch: { suggest_on?: boolean; auto_apply?: boolean }) => api.setPhotoSuggestConfig(slug, patch),
    onSuccess: (r, patch) => {
      toast.success(
        patch.suggest_on === true
          ? `${productName()} looks up photos for records without one, a few a minute`
          : patch.suggest_on === false
            ? "Records are no longer looked up for photos"
            : r.auto_apply
              ? `New records get the photo ${productName()} finds`
              : "New records are offered a photo to accept",
      );
      void qc.invalidateQueries({ queryKey: ["photo-suggest-config", slug] });
    },
    onError: (e) => toast.error(errorSentence(e, "Couldn't save that")),
  });
  if (!canEdit) return null;
  const on = cfg.data?.enabled === true;
  const suggestOn = suggestCfg.data?.suggest_on === true;
  const autoApply = suggestCfg.data?.auto_apply === true;
  return (
    <section className="rounded-xl border border-line dark:border-slate-700 bg-surface dark:bg-slate-900 p-4">
      <h2 className="text-sm font-semibold text-content dark:text-mortar-100">Scan photos</h2>
      <label className="mt-2 flex items-start gap-3 cursor-pointer">
        <input
          type="checkbox"
          checked={on}
          disabled={save.isPending || cfg.isLoading}
          onChange={(e) => save.mutate(e.target.checked)}
          className="mt-0.5 h-4 w-4 accent-cobble-600 shrink-0"
        />
        <span className="min-w-0">
          <span className="text-sm text-content dark:text-mortar-100">
            Pick the catalog photo with AI on every scan
          </span>
          <span className="block text-xs text-faint dark:text-slate-400">
            Off by default. On, each newly identified item gets its photo chosen the same way the
            ✨ Pick best button does - the product alone, correct colour, no people - with no tapping.
            It uses AI on every scan rather than only when you ask, never replaces a photo you chose
            yourself, and never pays twice for the same item.
          </span>
          <span className="block text-xs text-faint dark:text-slate-400 mt-1">
            This is WHETHER {productName()} picks photos on its own. Which AI does the picking is the
            "Pick the best product photo" row under "What each job uses" below - that one is
            routing, and it applies to the ✨ Pick best button too.
          </span>
        </span>
      </label>
      <label className="mt-3 flex items-start gap-3 cursor-pointer" data-testid="photo-suggest-on">
        <input
          type="checkbox"
          checked={suggestOn}
          disabled={saveSuggest.isPending || suggestCfg.isLoading}
          onChange={(e) => saveSuggest.mutate({ suggest_on: e.target.checked })}
          className="mt-0.5 h-4 w-4 accent-cobble-600 shrink-0"
        />
        <span className="min-w-0">
          <span className="text-sm text-content dark:text-mortar-100">Look up photos for records without one</span>
          <span className="block text-xs text-faint dark:text-slate-400">
            Off by default. On, a record without a photo, however it was made, is looked up on the web and
            offered a Suggested photo to accept or turn down; records you already have are looked up a few a
            minute. A suggestion is not added to Files until you choose Use it. No AI.
          </span>
        </span>
      </label>
      <label className={`mt-3 flex items-start gap-3 ${suggestOn ? "cursor-pointer" : "opacity-60"}`} data-testid="photo-suggest-auto-apply">
        <input
          type="checkbox"
          checked={autoApply}
          disabled={!suggestOn || saveSuggest.isPending || suggestCfg.isLoading}
          onChange={(e) => saveSuggest.mutate({ auto_apply: e.target.checked })}
          className="mt-0.5 h-4 w-4 accent-cobble-600 shrink-0"
        />
        <span className="min-w-0">
          <span className="text-sm text-content dark:text-mortar-100">
            Put the photo {productName()} finds on new records
          </span>
          <span className="block text-xs text-faint dark:text-slate-400">
            Off by default, and only while photos are looked up. On, the top match goes straight onto the
            record instead of waiting as a suggestion. A photo someone chose is never replaced.
          </span>
        </span>
      </label>
    </section>
  );
}

// The labels live in lib/ai-capability-labels.ts so a test can assert the
// contract's capabilities are all named. Re-exported for existing importers.
export { capabilityLabel } from "../lib/ai-capability-labels";
