import { useState } from "react";
import { Link } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { CollectionHeader, FieldPack, fieldNeed, fieldPackControlClass, QueryError, RecordFormModal, editOf, SearchInput, headerButton, useConfirm, useViewerRole, useListSearch, useCloseToOrigin, CustomFieldsPanel, ContributedDetailPanels, SecretInput, useCreateDraft, CreateDraftNote } from "@cobblr/platform-web";
import { roleSatisfies } from "@cobblr/platform-contract/org-roles";
import { dayHere, daysUntil, dayLabel } from "@cobblr/platform-contract/day";
import { Plus, Trash2 } from "lucide-react";
import type { Setup, Skill, Worker, WorkforceApi } from "./api.js";
import { CARD, Field, INPUT, PRIMARY, SECONDARY, useWrite } from "./parts.js";

/** Warn this many days before a certificate runs out. */
const EXPIRES_SOON_DAYS = 30;

export function skillFlag(s: Pick<Skill, "expires_on">, today: string): { label: string; tone: "bad" | "warn" } | null {
  if (!s.expires_on) return null;
  const left = daysUntil(s.expires_on, today);
  if (left < 0) return { label: "Expired", tone: "bad" };
  return left <= EXPIRES_SOON_DAYS ? { label: "Expires soon", tone: "warn" } : null;
}

export function Workers({ api, orgSlug, nav, openId, base }: { api: WorkforceApi; orgSlug: string; nav: React.ReactNode; openId: string | null; base: string }) {
  const admin = roleSatisfies(useViewerRole(), ["owner", "admin"]);
  const [q, setQ] = useListSearch("q");
  const closeWorker = useCloseToOrigin(`${base}/workers`);
  const [creating, setCreating] = useState(false);
  const [offset, setOffset] = useState(0);
  const workers = useQuery({ queryKey: ["workforce", orgSlug, "workers", q, offset], queryFn: () => api.workers(q, offset) });
  const setup = useQuery({ queryKey: ["workforce", orgSlug, "setup"], queryFn: () => api.setup() });
  const crewName = (id: string | null) => setup.data?.crews.find((c) => c.id === id)?.name;
  const shown = workers.data ? offset + workers.data.items.length : 0;

  return (
    <div className="space-y-4">
      <CollectionHeader
        title="workforce"
        count={workers.data ? `${workers.data.total} ${workers.data.total === 1 ? "worker" : "workers"}` : undefined}
        nav={nav}
        search={<SearchInput value={q} onChange={(v: string) => { setQ(v); setOffset(0); }} placeholder="Find a worker" />}
        actions={admin ? (
          <button type="button" onClick={() => setCreating(true)} className={headerButton("primary")}>
            <Plus size={14} /> New worker
          </button>
        ) : undefined}
      />
      {workers.isLoading && <div className="text-sm text-muted">Loading…</div>}
      {workers.isError && <QueryError what="your workers" onRetry={() => void workers.refetch()} />}
      {workers.data?.items.length === 0 && <div className="text-sm text-muted italic">{q ? "No worker matches." : "No workers yet."}</div>}
      <ul className="grid grid-cols-1 gap-2 sm:grid-cols-2">
        {workers.data?.items.map((w) => (
          <li key={w.id}>
            <Link to={`${base}/workers/${w.id}`} className={`${CARD} block hover:bg-subtle dark:hover:bg-slate-800`}>
              <div className="font-medium text-content dark:text-mortar-100">{w.name}</div>
              <div className="text-xs text-muted">
                {[w.employee_no ? `No. ${w.employee_no}` : null, crewName(w.crew_id), w.has_pin ? "has a PIN" : null, w.active ? null : "inactive"].filter(Boolean).join(" · ")}
              </div>
            </Link>
          </li>
        ))}
      </ul>
      {workers.data && (offset > 0 || !workers.data.complete) && (
        <div className="flex gap-2 items-center text-xs text-muted">
          <button type="button" className={SECONDARY} disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - 100))}>Previous</button>
          {offset + 1} to {shown} of {workers.data.total}
          <button type="button" className={SECONDARY} disabled={workers.data.complete || shown >= workers.data.total} onClick={() => setOffset(offset + 100)}>Next</button>
        </div>
      )}
      {creating && setup.data && <WorkerForm api={api} orgSlug={orgSlug} setup={setup.data} onClose={() => setCreating(false)} />}
      {openId && setup.data && <WorkerModal api={api} orgSlug={orgSlug} id={openId} setup={setup.data} admin={admin} onClose={closeWorker} />}
    </div>
  );
}

function WorkerFields({ setup, draft, set }: { setup: Setup; draft: Draft; set: (d: Draft) => void }) {
  const pick = (key: "crew_id" | "shift_id" | "default_pay_code_id", label: string, options: { id: string; name: string }[]) => (
    <Field label={label}>
      <select className={INPUT} value={draft[key]} onChange={(e) => set({ ...draft, [key]: e.target.value })}>
        <option value="">None</option>
        {options.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
      </select>
    </Field>
  );
  const write = (key: "name" | "employee_no" | "badge_code" | "notes", label: string) => (
    <Field label={label}>
      <input className={INPUT} value={draft[key]} onChange={(e) => set({ ...draft, [key]: e.target.value })} />
    </Field>
  );
  return (
    <>
      {write("name", "Name")}
      {write("employee_no", "Employee number")}
      {write("badge_code", "Badge code (scan it here)")}
      {pick("crew_id", "Crew", setup.crews)}
      {pick("shift_id", "Shift", setup.shifts)}
      {pick("default_pay_code_id", "Usual pay code", setup.pay_codes.filter((p) => !p.archived).map((p) => ({ id: p.id, name: `${p.code} ${p.name}` })))}
      {write("notes", "Notes")}
    </>
  );
}

type Draft = { name: string; employee_no: string; badge_code: string; crew_id: string; shift_id: string; default_pay_code_id: string; notes: string; active: boolean };
const draftOf = (w?: Worker): Draft => ({
  name: w?.name ?? "", employee_no: w?.employee_no ?? "", badge_code: w?.badge_code ?? "", crew_id: w?.crew_id ?? "",
  shift_id: w?.shift_id ?? "", default_pay_code_id: w?.default_pay_code_id ?? "", notes: w?.notes ?? "", active: w?.active ?? true,
});

/** The draft as the server stores it: an empty box is no value. */
const bodyOf = (d: Draft) => Object.fromEntries(Object.entries(d).map(([k, v]) => [k, v === "" ? null : v]));

export function WorkerForm({ api, orgSlug, setup, onClose }: { api: WorkforceApi; orgSlug: string; setup: Setup; onClose: () => void }) {
  const [draft, setDraft] = useState(draftOf());
  const kept = useCreateDraft({ form: "workforce:new-worker", slug: orgSlug, token: api.token(), values: draft, empty: draftOf(), restore: (v) => setDraft({ ...draftOf(), ...(v as Partial<Draft>) }) });
  const [chosen, setChosen] = useState<string | null>(null);
  const [another, setAnother] = useState(false);
  const people = useQuery({ queryKey: ["workforce", orgSlug, "people"], queryFn: () => api.people() });
  const same = (people.data?.items ?? []).filter((p) => p.name.trim().toLowerCase() === draft.name.trim().toLowerCase());
  const open = (people.data?.items ?? []).filter((p) => !p.worker_id);
  const listed = another ? undefined : (same.find((p) => p.person_id === chosen && !p.worker_id) ?? same.find((p) => !p.worker_id));
  const taken = !another && !listed && same.length > 0;
  const create = useWrite(orgSlug, async () => {
    const who = listed ? { person_id: listed.person_id } : another && same.length ? { another_person: true } : {};
    const w = await api.req<Worker>("POST", "/workers", { ...draft, ...who });
    kept.clear();
    return { summary: `Added ${w.name}.` };
  }, onClose);
  return (
    <RecordFormModal open onClose={onClose} title="New worker">
      <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); if (draft.name.trim() && !taken) create.mutate(); }}>
        <CreateDraftNote draft={kept} />
        {people.isError && <QueryError what="your people" onRetry={() => void people.refetch()} />}
        {open.length > 0 && (
          <Field label="From your people">
            <select className={INPUT} value={listed?.person_id ?? ""} onChange={(e) => { const p = open.find((o) => o.person_id === e.target.value); setChosen(p?.person_id ?? null); setAnother(false); setDraft({ ...draft, name: p?.name ?? "" }); }}>
              <option value="">Somebody new</option>
              {open.map((p) => <option key={p.person_id} value={p.person_id}>{p.name}</option>)}
            </select>
          </Field>
        )}
        <WorkerFields setup={setup} draft={draft} set={(d) => { if (d.name !== draft.name) setAnother(false); setDraft(d); }} />
        {same.length > 0 && (
          <div className="text-sm text-muted">
            {taken ? `${same[0]!.name} is already a worker.` : listed ? `${listed.name} is on your People list, and will clock in as that person.` : `A new person called ${draft.name.trim()} is added to your People list.`}
            <label className="flex min-h-11 items-center gap-2">
              <input type="checkbox" checked={another} onChange={(e) => setAnother(e.target.checked)} /> Somebody else with the same name
            </label>
          </div>
        )}
        <div className="flex justify-end gap-2">
          <button type="button" className={SECONDARY} onClick={onClose}>Cancel</button>
          <button type="submit" className={PRIMARY} disabled={!draft.name.trim() || taken || create.isPending}>Add worker</button>
        </div>
      </form>
    </RecordFormModal>
  );
}

function WorkerModal({ api, orgSlug, id, setup, admin, onClose }: { api: WorkforceApi; orgSlug: string; id: string; setup: Setup; admin: boolean; onClose: () => void }) {
  const worker = useQuery({ queryKey: ["workforce", orgSlug, "worker", id], queryFn: () => api.worker(id), retry: false });
  return (
    <RecordFormModal open onClose={onClose} title={worker.data?.name ?? "Worker"}>
      {worker.isLoading && <div className="text-sm text-muted">Loading…</div>}
      {worker.isError && <QueryError what="this worker" onRetry={() => void worker.refetch()} />}
      {worker.data && <WorkerEditor key={worker.data.id} api={api} orgSlug={orgSlug} worker={worker.data} setup={setup} admin={admin} onClose={onClose} />}
    </RecordFormModal>
  );
}

function WorkerEditor({ api, orgSlug, worker, setup, admin, onClose }: { api: WorkforceApi; orgSlug: string; worker: Worker & { skills: Skill[] }; setup: Setup; admin: boolean; onClose: () => void }) {
  const confirm = useConfirm();
  const [draft, setDraft] = useState(draftOf(worker));
  const [pin, setPin] = useState("");
  const [skill, setSkill] = useState({ skill: "", issued_on: "", expires_on: "" });
  // What the form opened with, moved on after each save, so the server can refuse an older copy.
  const [opened, setOpened] = useState(() => bodyOf(draftOf(worker)));
  const save = useWrite(orgSlug, async () => {
    const next = bodyOf(draft);
    const edit = editOf(opened, next);
    await api.req("PATCH", `/workers/${worker.id}`, edit.body, edit.headers);
    setOpened(next);
    return { summary: "Saved." };
  });
  const saveField = useWrite<Record<string, unknown>>(orgSlug, async (metadata) => {
    const e = editOf(worker, { metadata });
    await api.req("PATCH", `/workers/${worker.id}`, e.body, e.headers);
    return { summary: "Saved." };
  });
  const remove = useWrite(orgSlug, async () => {
    const out = await api.req<{ message?: string } | undefined>("DELETE", `/workers/${worker.id}`);
    return { summary: out?.message ?? `Deleted ${worker.name}.` };
  }, onClose);
  const savePin = useWrite(orgSlug, () => api.operate("POST", `/workers/${worker.id}/pin`, { pin }), () => setPin(""));
  const addSkill = useWrite(orgSlug, () => api.operate("POST", `/workers/${worker.id}/skills`, skill), () => setSkill({ skill: "", issued_on: "", expires_on: "" }));
  const removeSkill = useWrite<string>(orgSlug, (sid) => api.operate("DELETE", `/skills/${sid}`));
  const today = dayHere();

  return (
    <div className="space-y-5">
      {admin && (
        <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); save.mutate(); }}>
          <WorkerFields setup={setup} draft={draft} set={setDraft} />
          <label className="flex items-center gap-2 min-h-11 text-sm">
            <input type="checkbox" checked={draft.active} onChange={(e) => setDraft({ ...draft, active: e.target.checked })} /> Active
          </label>
          <div className="flex justify-between gap-2">
            <button type="button" className={SECONDARY} onClick={async () => {
              if (await confirm({ title: `Delete ${worker.name}?`, message: "A worker with hours on file is made inactive instead.", confirmLabel: "Delete", destructive: true })) remove.mutate();
            }}>Delete</button>
            <button type="submit" className={PRIMARY} disabled={!draft.name.trim() || save.isPending}>Save</button>
          </div>
        </form>
      )}

      {admin && (
        <form className="space-y-2" onSubmit={(e) => { e.preventDefault(); savePin.mutate(); }}>
          <Field label={worker.has_pin ? "Change PIN (4 to 8 digits)" : "Set a PIN (4 to 8 digits)"}>
            <SecretInput secret what="PIN" className={INPUT} inputMode="numeric" autoComplete="off" maxLength={8} value={pin} onChange={(e) => setPin(e.target.value.replace(/\D/g, ""))} />
          </Field>
          <button type="submit" className={SECONDARY} disabled={pin.length < 4 || savePin.isPending}>Save PIN</button>
        </form>
      )}

      <section className="space-y-2">
        <h3 className="text-sm font-semibold">Skills and certificates</h3>
        {worker.skills.length === 0 && <div className="text-sm text-muted italic">None recorded.</div>}
        <ul className="space-y-1">
          {worker.skills.map((s) => {
            const flag = skillFlag(s, today);
            return (
              <li key={s.id} className="flex items-center justify-between gap-2 text-sm">
                <span>
                  {s.skill}
                  {s.expires_on && <span className="text-muted">, valid to {dayLabel(s.expires_on)}</span>}
                  {flag && <span className={`ml-2 text-xs font-medium ${flag.tone === "bad" ? "text-red-600 dark:text-red-400" : "text-amber-700 dark:text-amber-400"}`}>{flag.label}</span>}
                </span>
                {admin && (
                  <button type="button" aria-label={`Remove ${s.skill}`} title={`Remove ${s.skill}`} className="h-11 w-11 inline-flex items-center justify-center text-muted" onClick={async () => {
                    if (await confirm({ title: `Remove ${s.skill}?`, message: `${worker.name} will no longer hold it.`, confirmLabel: "Remove", destructive: true })) removeSkill.mutate(s.id);
                  }}>
                    <Trash2 size={14} />
                  </button>
                )}
              </li>
            );
          })}
        </ul>
        {admin && (
          <form className="space-y-2" onSubmit={(e) => { e.preventDefault(); addSkill.mutate(); }}>
            <Field label="Skill"><input className={INPUT} value={skill.skill} onChange={(e) => setSkill({ ...skill, skill: e.target.value })} /></Field>
            <FieldPack maxCols={2} items={(["issued_on", "expires_on"] as const).map((key) => {
              const label = key === "issued_on" ? "Issued" : "Expires";
              return {
                need: fieldNeed(key, { control: "date", label }),
                node: <Field label={label}><input className={`${INPUT} ${fieldPackControlClass}`} type="date" value={skill[key]} onChange={(e) => setSkill({ ...skill, [key]: e.target.value })} /></Field>,
              };
            })} />
            <button type="submit" className={SECONDARY} disabled={!skill.skill.trim() || addSkill.isPending}>Add or renew skill</button>
          </form>
        )}
      </section>
      <CustomFieldsPanel entityKind="workforce:worker" entityId={worker.id} values={worker.metadata ?? {}} readOnly={!admin} onCommit={(name, value) => saveField.mutate({ [name]: value })} />
      <ContributedDetailPanels target="workforce:worker" ctx={{ slug: orgSlug, entityId: worker.id, entityTitle: worker.name }} />
    </div>
  );
}
