// Click a wire row → this modal opens. Shows full binding context
// (source kind, action, trigger, template, filter, args, bundle
// origin, timestamps) and lets you edit the template + enable flag.
// Destructive delete moved here too, behind a confirm modal.

import { errorSentence } from "@cobblr/platform-web";
import { useState, useEffect } from "react";
import { useBundleDetail } from "./useBundleDetail";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ExternalLink, Trash2, Pencil } from "lucide-react";
import { useNavigate } from "react-router-dom";
import { api, type PlatformBinding } from "../lib/api";
import { FEED_SCROLL } from "../lib/feed";
import { wireSentence } from "../lib/wireSentence";
import { Modal, useToast, useConfirm } from "@cobblr/platform-web";

interface Props {
  open: boolean;
  onClose: () => void;
  slug: string;
  binding: PlatformBinding | null;
  /** Opens the full WireComposer (edit every field) — wired up by the page. */
  onEdit?: (b: PlatformBinding) => void;
}

export function WireDetailModal({ open, onClose, slug, binding, onEdit }: Props) {
  const navigate = useNavigate();
  const bundleDetail = useBundleDetail(slug);
  const qc = useQueryClient();
  const toast = useToast();
  const confirm = useConfirm();

  const [template, setTemplate] = useState("");
  const [enabled, setEnabled] = useState(true);

  // Seed local state when the modal opens / target changes.
  useEffect(() => {
    if (binding) {
      setTemplate(binding.template ?? "");
      setEnabled(binding.enabled);
    }
  }, [binding?.id, binding?.template, binding?.enabled]);

  // This wire's own firings, asked of the log by its id: another wire with
  // the same action is someone else's history (#6129), and the newest fifty
  // of every wire would drop this one's on a busy workspace.
  const recent = useQuery({
    queryKey: ["wire-firings", slug, binding?.id],
    // paginate-ok: the newest fifty of one wire's runs, with the log's own total beside them; the full history is on /activity.
    queryFn: () => api.listActivity(slug, { actions: ["wire_fired", "wire_failed"], entityType: "binding", entityId: binding!.id, limit: 50 }),
    enabled: open && !!binding,
  });
  const matching = recent.data?.items ?? [];

  // Resolve the originating bundle so the Origin row can name it and
  // deep-link to that specific bundle — the binding only carries the
  // bundle's internal id. Shares the cached ["bundles", slug] list.
  const bundles = useQuery({
    queryKey: ["bundles", slug],
    queryFn: () => api.listBundles(slug),
    enabled: open && !!binding?.bundle_id,
  });
  const originBundle = binding?.bundle_id
    ? bundles.data?.items.find((b) => b.id === binding.bundle_id)
    : undefined;

  const save = useMutation({
    mutationFn: () =>
      api.updateBinding(slug, binding!.id, {
        template: template.trim() ? template : null,
        enabled,
      }),
    onSuccess: () => {
      toast.success("Wire saved.");
      void qc.invalidateQueries({ queryKey: ["bindings", slug] });
    },
    onError: (e: unknown) => {
      toast.error(errorSentence(e, "Couldn't save wire."));
    },
  });

  const remove = useMutation({
    mutationFn: () => api.deleteBinding(slug, binding!.id),
    onSuccess: () => {
      toast.success("Wire deleted.");
      void qc.invalidateQueries({ queryKey: ["bindings", slug] });
      onClose();
    },
    onError: (e: unknown) => {
      toast.error(errorSentence(e, "Couldn't delete wire."));
    },
  });

  async function handleDelete() {
    if (!binding) return;
    const ok = await confirm({
      title: "Delete this wire?",
      message: `${binding.source_kind} → ${binding.action_id}\n\nThis can't be undone. The action handler and source module aren't affected.`,
      confirmLabel: "Delete wire",
      destructive: true,
    });
    if (ok) remove.mutate();
  }

  if (!binding) return null;

  const dirty =
    (template.trim() || null) !== (binding.template ?? null) ||
    enabled !== binding.enabled;

  const said = wireSentence(binding);
  return (
    <Modal
      open={open}
      onClose={onClose}
      title="Wire detail"
      subtitle={`${binding.source_kind} → ${binding.action_id}`}
      size="lg"
    >
      <div className="min-w-0 space-y-5 [overflow-wrap:anywhere]">
        {/* The wire in words first (#6110); the ids are in the list below. */}
        {said.headline && (
          <div>
            <p className="text-sm text-content dark:text-mortar-100" data-testid="wire-detail-said">{said.headline}</p>
            {said.given && <p className="text-xs text-muted dark:text-slate-400" data-testid="wire-detail-given">{said.given}</p>}
          </div>
        )}
        {/* Origin / trigger / timestamps in a definition list */}
        <dl className="grid grid-cols-1 sm:grid-cols-3 gap-2 text-xs">
          <Row label="Source kind">
            <code className="font-mono text-accent dark:text-cobble-300">
              {binding.source_kind}
            </code>
          </Row>
          <Row label="Action">
            <code className="font-mono text-accent dark:text-cobble-300">
              {binding.action_id}
            </code>
          </Row>
          <Row label="Trigger">
            <span>
              {binding.trigger_type}
              {binding.trigger_event ? ` · ${binding.trigger_event}` : ""}
            </span>
          </Row>
          <Row label="Created">
            {new Date(binding.created_at).toLocaleString()}
          </Row>
          <Row label="Updated">
            {new Date(binding.updated_at).toLocaleString()}
          </Row>
          <Row label="Origin">
            {binding.bundle_id ? (
              <button
                type="button"
                // Opens ON TOP of this modal rather than navigating away (house
                // rule: a modal shows up on the page it was invoked from).
                onClick={() => {
                  if (originBundle) bundleDetail.open(originBundle.external_id);
                  else navigate("/bundles");
                }}
                className="text-accent hover:text-accent inline-flex items-center gap-1"
              >
                {originBundle?.name ?? "bundle"} <ExternalLink size={11} />
              </button>
            ) : (
              <span className="text-muted">user-authored</span>
            )}
          </Row>
        </dl>

        {/* Full edit — re-point source/action/trigger/args in the composer.
            (The inline fields below are the quick template + enable tweak.) */}
        {onEdit && (
          <button
            type="button"
            onClick={() => { onEdit(binding); onClose(); }}
            className="min-h-11 inline-flex items-center gap-1.5 rounded-md border border-line dark:border-slate-600 text-content dark:text-mortar-200 hover:bg-subtle dark:hover:bg-slate-800 text-xs font-medium px-2.5 py-1.5 transition"
          >
            <Pencil size={13} /> Edit all fields
          </button>
        )}

        {/* Editable fields */}
        <div className="space-y-3">
          <label className="block">
            <span className="block text-[10px] uppercase tracking-widest text-faint dark:text-slate-500 mb-1">
              Template
            </span>
            <input
              value={template}
              onChange={(e) => setTemplate(e.target.value)}
              placeholder="optional - uses entity defaults if blank"
              className="input min-h-11 font-mono text-xs"
            />
          </label>
          <label className="flex min-h-11 items-center gap-2 text-xs">
            <input
              type="checkbox"
              checked={enabled}
              onChange={(e) => setEnabled(e.target.checked)}
              className="accent-cobble-500"
            />
            <span className="uppercase tracking-widest text-muted dark:text-slate-400">
              Enabled
            </span>
          </label>
          {(!!binding.filter || !!binding.args) && (
            <details className="text-xs">
              <summary className="min-h-11 flex items-center uppercase tracking-widest text-[10px] text-faint dark:text-slate-500 cursor-pointer">
                Advanced (filter / args)
              </summary>
              <pre tabIndex={0} className="mt-2 p-2 rounded bg-subtle dark:bg-slate-800 font-mono text-[11px] overflow-x-auto text-content dark:text-mortar-200">
                {JSON.stringify({ filter: binding.filter, args: binding.args }, null, 2)}
              </pre>
            </details>
          )}
        </div>

        {/* Recent firings for this wire */}
        <div>
          <div className="text-[10px] uppercase tracking-widest text-accent mb-2">
            recent firings for this wire ({recent.data?.total ?? matching.length})
          </div>
          {matching.length === 0 ? (
            <div className="text-xs text-faint italic">
              No firings recorded yet for this binding.
            </div>
          ) : (
            <ul className={"space-y-1 " + FEED_SCROLL}>
              {matching.map((r) => {
                const failed = r.action === "wire_failed";
                const d = (r.diff ?? {}) as { error?: string; event?: string; declined?: boolean; reason?: string };
                return (
                  <li
                    key={r.id}
                    className={
                      "rounded-md border p-2 text-[11px] " +
                      (failed
                        ? "border-ember-200 bg-ember-50/60 dark:bg-slate-900 dark:border-ember-700/40"
                        : "border-line bg-surface dark:bg-slate-900 dark:border-slate-700")
                    }
                  >
                    <div className="flex flex-wrap items-center gap-2">
                      <span
                        className={
                          "text-[10px] uppercase " +
                          (failed ? "text-ember-500" : "text-moss-600")
                        }
                      >
                        {failed ? "failed" : d.declined ? "nothing to do" : "fired"}
                      </span>
                      <span className="tabular-nums text-[10px] text-faint">
                        {new Date(r.occurred_at).toLocaleString()}
                      </span>
                      {d.event && (
                        <span className="font-mono text-[10px] text-accent">
                          {d.event}
                        </span>
                      )}
                    </div>
                    {d.error && (
                      <div className="font-mono text-[10px] text-ember-600 dark:text-ember-300 mt-1 break-all">
                        {d.error}
                      </div>
                    )}
                    {d.declined && d.reason && (
                      <div className="text-[10px] text-faint mt-1 break-words">Nothing to do: {d.reason}</div>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </div>

        {/* Footer actions */}
        <div className="flex flex-wrap gap-2 items-center justify-between pt-3 border-t border-line dark:border-slate-700">
          <button
            onClick={handleDelete}
            disabled={remove.isPending}
            className="min-h-11 text-[10px] uppercase tracking-widest text-faint hover:text-ember-500 transition flex items-center gap-1"
          >
            <Trash2 size={11} /> delete wire
          </button>
          <div className="flex flex-wrap items-center gap-2">
            <button
              onClick={onClose}
              className="min-h-11 px-3 py-1.5 rounded-md text-sm font-medium text-content dark:text-slate-300 hover:bg-subtle dark:hover:bg-slate-800 transition"
            >
              Close
            </button>
            <button
              onClick={() => save.mutate()}
              disabled={!dirty || save.isPending}
              className="min-h-11 px-3 py-1.5 rounded-md text-sm font-medium bg-slate-700 hover:bg-slate-600 text-mortar-50 transition disabled:opacity-50"
            >
              {save.isPending ? "Saving…" : "Save"}
            </button>
          </div>
        </div>
      </div>
      {bundleDetail.element}
    </Modal>
  );
}

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div>
      <dt className="text-[10px] uppercase tracking-widest text-faint dark:text-slate-500 mb-0.5">
        {label}
      </dt>
      <dd className="text-content dark:text-mortar-100">{children}</dd>
    </div>
  );
}
