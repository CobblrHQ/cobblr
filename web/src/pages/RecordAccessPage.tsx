// /configuration/record-access: the workspace's sensitivity labels, and what
// left on paper or in a file from a labelled record.
import { useState, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Pencil, Plus, Trash2 } from "lucide-react";
import { errorSentence, inkOn, Modal, QueryError, useConfirm, usePageTitle, useToast } from "@cobblr/platform-web";
import { useActiveOrg } from "../auth/ActiveOrgContext";
import { api, type SensitivityLabel, type SensitivityLabelInput } from "../lib/api";
import { ConfigHeaderActions } from "../components/ConfigPageHeader";
import { AudiencePicker } from "../features/core-record-access/AudiencePicker";

const COLORS = [
  { hex: "#6b21a8", name: "Purple" },
  { hex: "#b91c1c", name: "Red" },
  { hex: "#c2410c", name: "Orange" },
  { hex: "#a16207", name: "Yellow" },
  { hex: "#15803d", name: "Green" },
  { hex: "#1d4ed8", name: "Blue" },
] as const;

export function RecordAccessPage() {
  usePageTitle("Record access");
  const { activeSlug: slug } = useActiveOrg();
  const qc = useQueryClient();
  const toast = useToast();
  const confirm = useConfirm();
  const [editing, setEditing] = useState<SensitivityLabel | "new" | null>(null);
  const labels = useQuery({ queryKey: ["sensitivity-labels", slug], queryFn: () => api.listSensitivityLabels(slug), enabled: !!slug });
  const audience = useQuery({ queryKey: ["access-audience", slug], queryFn: () => api.accessAudience(slug), enabled: !!slug, staleTime: 60_000 });
  const nameOf = (p: string) => audience.data?.items.find((c) => c.principal === p)?.label ?? "Someone who has left";
  const saved = () => {
    setEditing(null);
    void qc.invalidateQueries({ queryKey: ["sensitivity-labels", slug] });
    void qc.invalidateQueries({ queryKey: ["record-labels-used", slug] });
    void qc.invalidateQueries({ queryKey: ["record-access", slug] });
  };
  const remove = useMutation({
    mutationFn: (id: string) => api.deleteSensitivityLabel(slug, id),
    onSuccess: () => {
      toast.success("Label deleted.");
      saved();
    },
    onError: (e) => toast.error(errorSentence(e, "Couldn't delete that label")),
  });
  const items = labels.data?.items ?? [];

  return (
    <div className="space-y-8">
      <section className="space-y-3">
        {labels.data?.can_manage && (
          <ConfigHeaderActions>
            <button type="button" onClick={() => setEditing("new")} className="inline-flex min-h-11 items-center gap-1.5 rounded-md bg-cobble-600 px-3 text-sm font-medium text-white">
              <Plus size={14} /> New label
            </button>
          </ConfigHeaderActions>
        )}
        <p className="text-sm text-muted dark:text-slate-400">To hold back one record without a label, open it and press Restrict.</p>
        {labels.isError && <QueryError what="the labels" onRetry={() => void labels.refetch()} />}
        {labels.data && !items.length && <p className="text-sm text-muted dark:text-slate-400">No sensitivity labels yet. A shop that holds controlled drawings usually starts with one called CUI.</p>}
        <ul className="space-y-3">
          {items.map((l) => (
            <li key={l.id} className="overflow-hidden rounded-xl border border-line dark:border-slate-700 bg-surface dark:bg-slate-900" data-testid="sensitivity-label">
              <div className="px-3 py-0.5 text-center text-xs font-bold tracking-wide" style={{ background: l.color, color: inkOn(l.color) }}>
                {l.banner}
              </div>
              <div className="flex items-start justify-between gap-2 p-3">
                <div className="min-w-0 space-y-1 text-sm">
                  <div className="font-bold text-content dark:text-mortar-100">{l.name}</div>
                  <div className="text-muted dark:text-slate-400">{l.audience ? `Open to ${l.audience.map(nameOf).join(", ")} and the owner.` : "Open to everyone in the workspace."}</div>
                  <div className="text-muted dark:text-slate-400">
                    {l.allow_public ? "May be shared outside. " : "Stays in the workspace. "}
                    {l.allow_ai ? "AI may read it." : "Kept from AI outside this server."}
                  </div>
                  {l.handling && <div className="whitespace-pre-line text-muted dark:text-slate-400">{l.handling}</div>}
                </div>
                {labels.data?.can_manage && (
                  <div className="flex shrink-0">
                    <button type="button" aria-label={`Edit ${l.name}`} title={`Edit ${l.name}`} onClick={() => setEditing(l)} className="inline-flex min-h-11 min-w-11 items-center justify-center text-faint hover:text-accent">
                      <Pencil size={14} />
                    </button>
                    <button
                      type="button"
                      aria-label={`Delete ${l.name}`}
                      title={`Delete ${l.name}`}
                      disabled={remove.isPending}
                      onClick={async () => {
                        if (await confirm({ title: `Delete ${l.name}?`, message: "Only a label that is on no record can be deleted.", confirmLabel: "Delete label", destructive: true })) remove.mutate(l.id);
                      }}
                      className="inline-flex min-h-11 min-w-11 items-center justify-center text-faint hover:text-ember-500"
                    >
                      <Trash2 size={14} />
                    </button>
                  </div>
                )}
              </div>
            </li>
          ))}
        </ul>
      </section>
      {labels.data?.can_manage && <ExportLog slug={slug} />}
      {editing && <LabelModal key={editing === "new" ? "new" : editing.id} slug={slug} label={editing === "new" ? null : editing} onClose={() => setEditing(null)} onSaved={saved} />}
    </div>
  );
}

function ExportLog({ slug }: { slug: string }) {
  const [offset, setOffset] = useState(0);
  const q = useQuery({ queryKey: ["record-exports", slug, offset], queryFn: () => api.listRecordExports(slug, offset), placeholderData: (p) => p });
  const items = q.data?.items ?? [];
  const pager = "min-h-11 rounded-md border border-line dark:border-slate-700 px-3 text-sm disabled:opacity-50";
  return (
    <section className="space-y-2" data-testid="record-exports">
      <h2 className="text-sm font-semibold text-content dark:text-mortar-100">What left</h2>
      <p className="text-sm text-muted dark:text-slate-400">Every print, PDF, file and spreadsheet of a labelled record: who, what and when.</p>
      {q.isError && <QueryError what="the export log" onRetry={() => void q.refetch()} />}
      {q.data && !items.length && <p className="text-sm text-muted dark:text-slate-400">Nothing labelled has left yet.</p>}
      <ul className="divide-y divide-line dark:divide-slate-800">
        {items.map((e) => (
          <li key={e.id} className="py-2 text-sm">
            <div className="text-content dark:text-mortar-100 break-words">
              {e.record_title} <span className="text-muted dark:text-slate-400">({e.label_names.join(", ")})</span>
            </div>
            <div className="text-muted dark:text-slate-400 break-words">
              {e.how}
              {e.detail ? `: ${e.detail}` : ""} by {e.user_name ?? "the workspace itself"}, {new Date(e.at).toLocaleString()}
            </div>
          </li>
        ))}
      </ul>
      {(offset > 0 || q.data?.complete === false) && (
        <div className="flex gap-2">
          <button type="button" className={pager} disabled={!offset} onClick={() => setOffset(Math.max(0, offset - 50))}>Newer</button>
          <button type="button" className={pager} disabled={q.data?.complete !== false} onClick={() => setOffset(offset + 50)}>Older</button>
        </div>
      )}
    </section>
  );
}

function Tick({ checked, onChange, title, hint }: { checked: boolean; onChange: (v: boolean) => void; title: string; hint: string }) {
  return (
    <label className="flex min-h-11 cursor-pointer items-start gap-2 py-1">
      <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} className="accent-cobble-500 mt-1 shrink-0" />
      <span className="min-w-0">
        <span className="block text-sm text-content dark:text-mortar-100">{title}</span>
        <span className="block text-xs text-muted dark:text-slate-400">{hint}</span>
      </span>
    </label>
  );
}

function LabelModal({ slug, label, onClose, onSaved }: { slug: string; label: SensitivityLabel | null; onClose: () => void; onSaved: () => void }) {
  const [v, setV] = useState<SensitivityLabelInput>(
    label
      ? { name: label.name, banner: label.banner, handling: label.handling, color: label.color, audience: label.audience, allow_public: label.allow_public, allow_ai: label.allow_ai }
      : { name: "", banner: "", handling: null, color: COLORS[0].hex, audience: [], allow_public: false, allow_ai: false },
  );
  const set = (p: Partial<SensitivityLabelInput>) => setV((o) => ({ ...o, ...p }));
  const save = useMutation({ mutationFn: () => api.saveSensitivityLabel(slug, label?.id ?? null, { ...v, banner: v.banner.trim() || v.name.trim().toUpperCase() }), onSuccess: onSaved });
  const ready = !!v.name.trim() && (v.audience === null || v.audience.length > 0);
  const field = "mb-1 block text-xs text-muted dark:text-slate-400";
  return (
    <Modal
      open
      onClose={onClose}
      title={label ? `Edit ${label.name}` : "New sensitivity label"}
      size="lg"
      footer={
        <div className="flex gap-2">
          <button type="button" onClick={onClose} className="min-h-11 flex-1 rounded-md border border-line dark:border-slate-700 text-sm">Cancel</button>
          <button type="submit" form="sensitivity-label" disabled={!ready || save.isPending} className="min-h-11 flex-1 rounded-md bg-cobble-600 text-sm font-medium text-white disabled:opacity-50">{label ? "Save" : "Create label"}</button>
        </div>
      }
    >
      <form
        id="sensitivity-label"
        className="space-y-4"
        onSubmit={(e: FormEvent) => {
          e.preventDefault();
          if (ready) save.mutate();
        }}
      >
        <label className="block">
          <span className={field}>Name</span>
          <input className="input" required maxLength={60} value={v.name} onChange={(e) => set({ name: e.target.value })} placeholder="CUI" />
        </label>
        <label className="block">
          <span className={field}>Banner, on every screen and printed page</span>
          <input className="input" maxLength={120} value={v.banner} onChange={(e) => set({ banner: e.target.value })} placeholder={v.name.trim().toUpperCase() || "CONTROLLED UNCLASSIFIED INFORMATION"} />
        </label>
        <fieldset>
          <legend className={field}>Colour</legend>
          <div className="flex flex-wrap gap-2">
            {COLORS.map((c) => (
              <button key={c.hex} type="button" aria-label={c.name} title={c.name} aria-pressed={v.color === c.hex} onClick={() => set({ color: c.hex })} className={`h-11 w-11 rounded-full border-4 ${v.color === c.hex ? "border-accent" : "border-transparent"}`} style={{ background: c.hex }} />
            ))}
          </div>
        </fieldset>
        <label className="block">
          <span className={field}>Handling instructions (optional)</span>
          <textarea className="input" rows={3} maxLength={2000} value={v.handling ?? ""} onChange={(e) => set({ handling: e.target.value || null })} placeholder="Lock printed copies away. Shred, never bin." />
        </label>
        <div className="space-y-2">
          <Tick checked={v.audience === null} onChange={(on) => set({ audience: on ? null : [] })} title="Everyone in the workspace can open it" hint="Turn this off to keep labelled records to the roles and people you pick." />
          {v.audience !== null && <AudiencePicker slug={slug} value={v.audience} onChange={(audience) => set({ audience })} />}
        </div>
        <div>
          <Tick checked={v.allow_public} onChange={(allow_public) => set({ allow_public })} title="May leave the workspace" hint="Public pages, guests, shares with another workspace, and messages sent through outside services." />
          <Tick checked={v.allow_ai} onChange={(allow_ai) => set({ allow_ai })} title="AI outside this server may read it" hint="Off, an AI you run on this server can still help with it. Assistants connected from outside cannot see it." />
        </div>
        {save.isError && <p role="alert" className="text-sm text-ember-600 dark:text-ember-400">{errorSentence(save.error)}</p>}
      </form>
    </Modal>
  );
}
