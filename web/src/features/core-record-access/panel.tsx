// Who may open this record, and the sensitivity labels on it.
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "react-router-dom";
import { Lock, Plus, X } from "lucide-react";
import { errorSentence, Modal, useConfirm, useToast, type EntityDetailPanelCtx } from "@cobblr/platform-web";
import { useActiveOrg } from "../../auth/ActiveOrgContext";
import { api, ApiError, type RecordAccess } from "../../lib/api";
import { useCan } from "../../lib/can";
import { AudiencePicker } from "./AudiencePicker";

const pill = "inline-flex min-h-11 sm:min-h-8 items-center gap-1.5 rounded-full border px-2.5 text-xs";
const add = `${pill} border-dashed border-line dark:border-slate-600 text-muted hover:border-cobble-500 hover:text-accent transition`;

export function RecordAccessPanel({ ctx }: { ctx: EntityDetailPanelCtx }) {
  const { activeSlug: slug } = useActiveOrg();
  const kind = ctx.kind ?? "";
  const id = ctx.entityId;
  const qc = useQueryClient();
  const toast = useToast();
  const confirm = useConfirm();
  const navigate = useNavigate();
  const [open, setOpen] = useState<"restrict" | "label" | null>(null);
  const mayRestrict = useCan("core-record-access:restrict-record") === true;
  const q = useQuery({ queryKey: ["record-access", slug, id], queryFn: () => api.recordAccess(slug, kind, id), enabled: !!slug && kind.includes(":") && !!id });
  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ["record-access", slug, id] });
    if (kind === "platform:instance") void qc.invalidateQueries({ queryKey: ["instances", slug] });
  };

  const label = useMutation({
    mutationFn: (v: { label: string; even_if_hidden?: boolean }) => api.labelRecord(slug, kind, id, v),
    onSuccess: (done) => {
      setOpen(null);
      toast.success(`Labelled ${done.label}.`);
      if (done.hidden_from_you) {
        // It is gone for this person: so is everything the page still holds of it.
        navigate("/");
        void qc.invalidateQueries();
      } else {
        void qc.invalidateQueries({ queryKey: ["record-labels-used", slug] });
        refresh();
      }
    },
    onError: async (e, v) => {
      if (e instanceof ApiError && e.code === "you_would_lose_it") {
        if (await confirm({ title: "This will hide it from you", message: errorSentence(e), confirmLabel: "Label it", destructive: true })) label.mutate({ ...v, even_if_hidden: true });
        return;
      }
      toast.error(errorSentence(e, "Couldn't add that label"));
    },
  });
  const unlabel = useMutation({
    mutationFn: (labelId: string) => api.unlabelRecord(slug, kind, id, labelId),
    onSuccess: refresh,
    onError: (e) => toast.error(errorSentence(e, "Couldn't take that label off")),
  });
  const openUp = useMutation({
    mutationFn: () => api.openUpRecord(slug, kind, id),
    onSuccess: refresh,
    onError: (e) => toast.error(errorSentence(e, "Couldn't open it up")),
  });

  const a = q.data;
  if (!a) return null;
  const isList = kind === "platform:instance";
  const quiet = !a.restricted && !a.labels.length;
  if (quiet && !a.can_manage && !a.available_labels.length) return null;

  return (
    <section data-testid="record-access">
      <h3 className="text-[10px] uppercase tracking-widest text-accent mb-2">access</h3>
      <div className="flex flex-wrap items-center gap-2">
        {a.labels.map((l) => (
          <span key={l.id} className={`${pill} font-semibold`} style={{ borderColor: l.color, background: `${l.color}22` }} title={l.handling ?? undefined}>
            {l.name}
            {a.can_manage && (
              <button
                type="button"
                aria-label={`Take ${l.name} off`}
                title={`Take ${l.name} off`}
                disabled={unlabel.isPending}
                onClick={async () => {
                  if (await confirm({ title: `Take ${l.name} off?`, message: `Its banner goes, and anyone ${l.name} was keeping out can open this record again unless something else restricts it.`, confirmLabel: "Take it off", destructive: true })) unlabel.mutate(l.id);
                }}
                className="-mr-1 inline-flex min-h-11 min-w-11 sm:min-h-8 sm:min-w-8 items-center justify-center text-faint hover:text-ember-500"
              >
                <X size={12} />
              </button>
            )}
          </span>
        ))}
        {!isList && a.available_labels.length > 0 && (
          <button type="button" className={add} onClick={() => setOpen("label")}>
            <Plus size={10} /> Sensitivity label
          </button>
        )}
        {a.can_manage && mayRestrict && (
          <button type="button" className={add} onClick={() => setOpen("restrict")}>
            <Lock size={10} /> {a.restricted ? "Change who can open it" : "Restrict"}
          </button>
        )}
      </div>
      {a.restricted && (
        <p className="mt-2 text-sm text-content dark:text-mortar-200">
          Only {a.restricted.audience_names.join(", ")} and the owner can open this.
          {a.restricted.note && <span className="text-muted dark:text-slate-400"> {a.restricted.note}</span>}
          {a.can_manage && (
            <button
              type="button"
              disabled={openUp.isPending}
              className="ml-2 min-h-11 sm:min-h-8 text-accent underline"
              onClick={async () => {
                if (await confirm({ title: "Open it to everyone here?", message: "Everyone in the workspace who can see this kind of record will see this one, unless a sensitivity label still keeps them out.", confirmLabel: "Open it up", destructive: true })) openUp.mutate();
              }}
            >
              Open it to everyone
            </button>
          )}
        </p>
      )}
      {a.labels.filter((l) => l.handling).map((l) => (
        <p key={l.id} className="mt-2 whitespace-pre-line text-sm text-muted dark:text-slate-400">
          {l.name}: {l.handling}
        </p>
      ))}
      {open === "label" && (
        <Modal open onClose={() => setOpen(null)} title="Add a sensitivity label" size="sm">
          <div className="grid gap-2">
            {a.available_labels.map((l) => (
              <button key={l.id} type="button" disabled={label.isPending} onClick={() => label.mutate({ label: l.id })} className="flex min-h-11 items-center gap-3 rounded-md border border-line dark:border-slate-700 px-3 text-left text-sm text-content dark:text-mortar-100 hover:border-accent">
                <span aria-hidden className="h-4 w-4 shrink-0 rounded-full" style={{ background: l.color }} />
                {l.name}
              </button>
            ))}
          </div>
        </Modal>
      )}
      {open === "restrict" && mayRestrict && <RestrictModal slug={slug} kind={kind} id={id} now={a.restricted} onClose={() => setOpen(null)} onSaved={() => { setOpen(null); refresh(); }} />}
    </section>
  );
}

function RestrictModal({ slug, kind, id, now, onClose, onSaved }: { slug: string; kind: string; id: string; now: RecordAccess["restricted"]; onClose: () => void; onSaved: () => void }) {
  const toast = useToast();
  const mayRestrict = useCan("core-record-access:restrict-record") === true;
  const [audience, setAudience] = useState<string[]>(now?.audience ?? []);
  const [note, setNote] = useState(now?.note ?? "");
  const save = useMutation({
    mutationFn: () => api.restrictRecord(slug, kind, id, { audience, note: note.trim() || null }),
    onSuccess: () => {
      toast.success("Restricted.");
      onSaved();
    },
  });
  return (
    <Modal
      open
      onClose={onClose}
      title="Who can open this"
      subtitle="For everyone else it is not there: not in a list, a search, a count or an export."
      footer={
        <div className="flex gap-2">
          <button type="button" onClick={onClose} className="min-h-11 flex-1 rounded-md border border-line dark:border-slate-700 text-sm">Cancel</button>
          <button type="button" disabled={!mayRestrict || !audience.length || save.isPending} onClick={() => save.mutate()} className="min-h-11 flex-1 rounded-md bg-cobble-600 text-sm font-medium text-white disabled:opacity-50">Restrict</button>
        </div>
      }
    >
      <div className="space-y-3">
        {kind === "platform:instance" && <p className="text-sm text-muted">Automations you build can copy a record's title into another list, and webhooks and message templates can carry words out of this private list.</p>}
        <AudiencePicker slug={slug} value={audience} onChange={setAudience} />
        <label className="block">
          <span className="mb-1 block text-xs text-muted dark:text-slate-400">Why (optional)</span>
          <input className="input" value={note} maxLength={500} onChange={(e) => setNote(e.target.value)} placeholder="Customer asked for a named team" />
        </label>
        {save.isError && <p role="alert" className="text-sm text-ember-600 dark:text-ember-400">{errorSentence(save.error)}</p>}
      </div>
    </Modal>
  );
}
