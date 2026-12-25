// The dated entries about one record (link-entries.ts): newest first, a type
// and a since filter, and a button that writes one. The universal panel; it
// draws nothing on a record no list keeps entries about.
import { useState, type FormEvent } from "react";
import { Link as RouterLink } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { Plus } from "lucide-react";
import { FieldValueEditor, RecordFormModal, errorSentence, useRunAction, type EntityDetailPanelCtx } from "@cobblr/platform-web";
import { changedSince, type EntriesAnswer } from "@cobblr/platform-contract/link-entries";
import { dayHere, dayLabel } from "@cobblr/platform-contract/day";
import { api } from "../../lib/api";
import { useDetailRoute } from "../../lib/useDetailRoute";

type List = EntriesAnswer["lists"][number];
const A_DATE = "a-date";

export function EntriesPanel({ ctx }: { ctx: EntityDetailPanelCtx }) {
  const kind = ctx.kind ?? "";
  const q = useQuery({
    queryKey: ["entries", ctx.slug, kind, ctx.entityId],
    queryFn: () => api.recordEntries(ctx.slug, kind, ctx.entityId),
    enabled: !!ctx.slug && !!kind,
  });
  if (!q.data?.lists?.length) return null;
  return (
    <>
      {q.data.lists.map((list) => (
        <EntryList key={list.instance} ctx={ctx} list={list} answer={q.data} />
      ))}
    </>
  );
}

export function EntryList({ ctx, list, answer }: { ctx: EntityDetailPanelCtx; list: List; answer: EntriesAnswer }) {
  const detailRoute = useDetailRoute(ctx.slug);
  const [type, setType] = useState("");
  const [since, setSince] = useState("");
  const [day, setDay] = useState("");
  const [adding, setAdding] = useState(false);
  const mine = answer.items.filter((i) => i.instance === list.instance);
  const moment = answer.moments.find((m) => m.id === since);
  const from = moment ? { day: moment.day, at: moment.at } : since === A_DATE && day ? { day } : null;
  const shown = mine.filter((i) => (!type || i.type === type) && (!from || changedSince(i, from)));
  const filtered = !!type || !!from;

  return (
    <section className="w-full min-w-0" data-testid="entries-panel">
      <div className="flex items-center justify-between gap-2 mb-2">
        <h3 className="text-[10px] uppercase tracking-widest text-accent">{list.title}</h3>
        <button type="button" onClick={() => setAdding(true)} className="text-xs text-accent inline-flex items-center gap-1 min-h-8" data-testid="entry-add">
          <Plus size={12} /> {list.add}
        </button>
      </div>
      {mine.length === 0 ? (
        <p className="text-xs text-faint italic">Nothing written down yet.</p>
      ) : (
        <>
          <div className="flex flex-wrap items-center gap-2 mb-2">
            <select className="input !w-auto" aria-label="Type" value={type} onChange={(e) => setType(e.target.value)} data-testid="entry-type">
              <option value="">All types</option>
              {list.types.map((t) => (
                <option key={t} value={t}>{t}</option>
              ))}
            </select>
            <select className="input !w-auto" aria-label="Since" value={since} onChange={(e) => setSince(e.target.value)} data-testid="entry-since">
              <option value="">All time</option>
              {answer.moments.map((m) => (
                <option key={m.id} value={m.id}>{`Since ${m.label.toLowerCase()} (${dayLabel(m.day)})`}</option>
              ))}
              <option value={A_DATE}>Since a date</option>
            </select>
            {since === A_DATE && (
              <input type="date" className="input !w-auto" aria-label="Since this date" value={day} onChange={(e) => setDay(e.target.value)} />
            )}
          </div>
          {shown.length === 0 ? (
            <p className="text-xs text-faint italic">{filtered ? "Nothing matches." : "Nothing written down yet."}</p>
          ) : (
            <ul className="space-y-1">
              {shown.map((i) => {
                const to = detailRoute(i.kind, i.id);
                return (
                  <li key={i.id} className="px-2 py-1.5 border border-line dark:border-slate-700 rounded text-xs min-w-0" data-testid="entry-row">
                    <div className="flex flex-wrap items-baseline gap-x-2">
                      <span className="text-muted tabular-nums">{dayLabel(i.day)}</span>
                      {i.type && <span className="rounded-full border border-line dark:border-slate-600 px-1.5 text-muted">{i.type}</span>}
                      {to ? (
                        <RouterLink to={to} className="font-medium text-content dark:text-mortar-100 hover:underline break-words">{i.title}</RouterLink>
                      ) : (
                        <span className="font-medium text-content dark:text-mortar-100 break-words">{i.title}</span>
                      )}
                    </div>
                    {i.fields.length > 0 && (
                      <dl className="mt-0.5">
                        {i.fields.map((f) => (
                          <div key={f.name} className="flex gap-1 min-w-0">
                            <dt className="text-muted shrink-0">{f.label}:</dt>
                            <dd className="break-words min-w-0"><EntryValue type={f.type} value={f.value} /></dd>
                          </div>
                        ))}
                      </dl>
                    )}
                    {(i.by_itself || i.written_by) && (
                      <div className="text-faint">{i.by_itself ? "Written by itself" : `Written by ${i.written_by}`}</div>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </>
      )}
      {adding && <AddEntry ctx={ctx} list={list} onClose={() => setAdding(false)} />}
    </section>
  );
}

function EntryValue({ type, value }: { type: string; value: unknown }) {
  if (type === "boolean") return <>{value === true || value === "true" ? "Yes" : "No"}</>;
  if (type === "date") return <>{dayLabel(value)}</>;
  const text = String(value);
  return /^https?:\/\//i.test(text) ? (
    <a href={text} target="_blank" rel="noreferrer" className="text-accent hover:underline break-all">{text}</a>
  ) : (
    <>{text}</>
  );
}

function AddEntry({ ctx, list, onClose }: { ctx: EntityDetailPanelCtx; list: List; onClose: () => void }) {
  const kind = `${list.instance}:item`;
  // PRESS-ARGS: this form is the asking: the list's own fields, and its name for what happened.
  const run = useRunAction();
  const defs = useQuery({
    queryKey: ["field-defs", ctx.slug, kind, "effective"],
    queryFn: () => api.listFieldDefs(ctx.slug, kind, true),
  });
  const [name, setName] = useState("");
  const [values, setValues] = useState<Record<string, unknown>>(() => ({ [list.date_field]: dayHere() }));
  const [busy, setBusy] = useState(false);
  const [refusal, setRefusal] = useState<string | null>(null);

  const save = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setRefusal(null);
    try {
      await run({
        actionId: "records:add-entry",
        entityKind: ctx.kind,
        entityId: ctx.entityId,
        args: { ...values, list: list.instance, name: name.trim() },
      });
      onClose();
    } catch (err) {
      setRefusal(errorSentence(err));
      setBusy(false);
    }
  };

  return (
    <RecordFormModal open onClose={onClose} title={list.add}>
      <form onSubmit={save} className="space-y-3">
        <label className="block">
          <span className="block text-[10px] uppercase tracking-widest text-faint dark:text-slate-500 mb-1">What happened</span>
          <input className="input w-full" required maxLength={200} value={name} onChange={(e) => setName(e.target.value)} data-testid="entry-name" />
        </label>
        {(defs.data?.items ?? []).map((def) => (
          <FieldValueEditor
            key={def.name}
            def={def}
            kind={kind}
            draftOnly
            value={values[def.name]}
            onCommit={(v) => setValues((cur) => ({ ...cur, [def.name]: v }))}
          />
        ))}
        {!values[list.date_field] && <p className="text-xs text-muted">Left without a date, it is dated today.</p>}
        {refusal && (
          <p role="alert" className="text-xs text-ember-600 dark:text-ember-400" data-testid="mutation-error">{refusal}</p>
        )}
        <div className="flex justify-end gap-2">
          <button type="button" className="min-h-10 px-3 text-sm text-muted" onClick={onClose}>Cancel</button>
          <button type="submit" className="min-h-10 rounded-md bg-accent px-4 text-sm font-medium text-white disabled:opacity-50" disabled={busy || defs.isLoading || !name.trim()} data-testid="entry-save">
            {busy ? "Saving…" : "Save"}
          </button>
        </div>
      </form>
    </RecordFormModal>
  );
}
