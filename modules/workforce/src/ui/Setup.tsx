import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { CollectionHeader, QueryError, RecordFormModal, useConfirm, useViewerRole } from "@cobblr/platform-web";
import { roleSatisfies } from "@cobblr/platform-contract/org-roles";
import type { Settings, Setup as SetupData, WorkforceApi } from "./api.js";
import { CARD, Field, INPUT, PRIMARY, SECONDARY, useWrite } from "./parts.js";

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

type Kind = "crews" | "shifts" | "pay-codes";
interface Editing {
  kind: Kind;
  id?: string;
  values: Record<string, string>;
  days: number[];
}
const FIELDS: Record<Kind, { key: string; label: string; type?: string }[]> = {
  crews: [{ key: "name", label: "Name" }, { key: "notes", label: "Notes" }],
  shifts: [{ key: "name", label: "Name" }, { key: "start_time", label: "Starts", type: "time" }, { key: "end_time", label: "Ends (before the start means overnight)", type: "time" }, { key: "unpaid_break_minutes", label: "Unpaid break, minutes" }],
  "pay-codes": [{ key: "code", label: "Code" }, { key: "name", label: "Name" }, { key: "multiplier", label: "Pay multiplier" }],
};
const NOUN: Record<Kind, string> = { crews: "crew", shifts: "shift", "pay-codes": "pay code" };

export function Setup({ api, orgSlug, nav }: { api: WorkforceApi; orgSlug: string; nav: React.ReactNode }) {
  const admin = roleSatisfies(useViewerRole(), ["owner", "admin"]);
  const confirm = useConfirm();
  const [editing, setEditing] = useState<Editing | null>(null);
  const setup = useQuery({ queryKey: ["workforce", orgSlug, "setup"], queryFn: () => api.setup() });
  const remove = useWrite<{ kind: Kind; id: string }>(orgSlug, (v) => api.operate("DELETE", `/${v.kind}/${v.id}`));

  const section = (kind: Kind, title: string, rows: { id: string; title: string; detail: string; values: Record<string, string>; days?: number[] }[]) => (
    <section className="space-y-2">
      <div className="flex items-center justify-between gap-2">
        <h2 className="text-sm font-semibold">{title}</h2>
        {admin && <button type="button" className={SECONDARY} onClick={() => setEditing({ kind, values: {}, days: [] })}>Add {NOUN[kind]}</button>}
      </div>
      {rows.length === 0 && <div className="text-sm text-muted italic">None yet.</div>}
      <ul className="space-y-2">
        {rows.map((r) => (
          <li key={r.id} className={`${CARD} flex items-center justify-between gap-2 text-sm`}>
            <div>
              <div className="font-medium">{r.title}</div>
              <div className="text-xs text-muted">{r.detail}</div>
            </div>
            {admin && (
              <div className="flex gap-2">
                <button type="button" className={SECONDARY} onClick={() => setEditing({ kind, id: r.id, values: r.values, days: r.days ?? [] })}>Edit</button>
                <button type="button" className={SECONDARY} onClick={async () => {
                  const verb = kind === "pay-codes" ? "Retire" : "Remove";
                  if (await confirm({ title: `${verb} ${r.title}?`, message: kind === "pay-codes" ? "Past hours keep this code." : "Workers on it are kept.", confirmLabel: verb, destructive: true })) remove.mutate({ kind, id: r.id });
                }}>{kind === "pay-codes" ? "Retire" : "Remove"}</button>
              </div>
            )}
          </li>
        ))}
      </ul>
    </section>
  );

  return (
    <div className="space-y-5">
      <CollectionHeader title="workforce" nav={nav} />
      {setup.isLoading && <div className="text-sm text-muted">Loading…</div>}
      {setup.isError && <QueryError what="your setup" onRetry={() => void setup.refetch()} />}
      {setup.data && (
        <>
          {section("crews", "Crews", setup.data.crews.map((c) => ({ id: c.id, title: c.name, detail: c.notes ?? "", values: { name: c.name, notes: c.notes ?? "" } })))}
          {section("shifts", "Shifts", setup.data.shifts.map((s) => ({
            id: s.id,
            title: s.name,
            detail: `${s.start_time} to ${s.end_time}, ${s.unpaid_break_minutes} min unpaid break${s.days.length ? `, ${s.days.map((d) => DAYS[d]).join(" ")}` : ""}`,
            values: { name: s.name, start_time: s.start_time, end_time: s.end_time, unpaid_break_minutes: String(s.unpaid_break_minutes) },
            days: s.days,
          })))}
          {section("pay-codes", "Pay codes", setup.data.pay_codes.filter((p) => !p.archived).map((p) => ({
            id: p.id, title: `${p.code} ${p.name}`, detail: `Multiplier ${p.multiplier}`, values: { code: p.code, name: p.name, multiplier: p.multiplier },
          })))}
          <OvertimeRules key={JSON.stringify(setup.data.settings)} api={api} orgSlug={orgSlug} setup={setup.data} admin={admin} />
        </>
      )}
      {editing && <EditRow api={api} orgSlug={orgSlug} editing={editing} set={setEditing} />}
    </div>
  );
}

function EditRow({ api, orgSlug, editing, set }: { api: WorkforceApi; orgSlug: string; editing: Editing; set: (e: Editing | null) => void }) {
  const close = () => set(null);
  const save = useWrite(orgSlug, () => {
    const body = { ...editing.values, ...(editing.kind === "shifts" ? { days: editing.days } : {}) };
    return editing.id ? api.operate("PATCH", `/${editing.kind}/${editing.id}`, body) : api.operate("POST", `/${editing.kind}`, body);
  }, close);
  return (
    <RecordFormModal open onClose={close} title={`${editing.id ? "Change" : "Add"} ${NOUN[editing.kind]}`}>
      <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); save.mutate(); }}>
        {FIELDS[editing.kind].map((f) => (
          <Field key={f.key} label={f.label}>
            <input className={INPUT} type={f.type ?? "text"} value={editing.values[f.key] ?? ""} onChange={(e) => set({ ...editing, values: { ...editing.values, [f.key]: e.target.value } })} />
          </Field>
        ))}
        {editing.kind === "shifts" && (
          <div className="flex flex-wrap gap-3">
            {DAYS.map((d, i) => (
              <label key={d} className="flex items-center gap-1 min-h-11 text-sm">
                <input type="checkbox" checked={editing.days.includes(i)} onChange={(e) => set({ ...editing, days: e.target.checked ? [...editing.days, i].sort() : editing.days.filter((x) => x !== i) })} />
                {d}
              </label>
            ))}
          </div>
        )}
        <div className="flex justify-end gap-2">
          <button type="button" className={SECONDARY} onClick={close}>Cancel</button>
          <button type="submit" className={PRIMARY} disabled={save.isPending}>Save</button>
        </div>
      </form>
    </RecordFormModal>
  );
}

const hoursBox = (minutes: number | null) => (minutes == null ? "" : String(minutes / 60));
/** Hours as typed ("8", "37.5") to minutes; empty turns the rule off. */
export function minutesTyped(text: string): number | null | undefined {
  const t = text.trim().replace(",", ".");
  if (!t) return null;
  return /^\d+(\.\d+)?$/.test(t) ? Math.round(parseFloat(t) * 60) : undefined;
}

function OvertimeRules({ api, orgSlug, setup, admin }: { api: WorkforceApi; orgSlug: string; setup: SetupData; admin: boolean }) {
  const s: Settings = setup.settings;
  const [daily, setDaily] = useState(hoursBox(s.daily_overtime_after_minutes));
  const [weekly, setWeekly] = useState(hoursBox(s.weekly_overtime_after_minutes));
  const [start, setStart] = useState(String(s.week_starts_on));
  const [code, setCode] = useState(s.overtime_pay_code_id ?? "");
  const d = minutesTyped(daily);
  const w = minutesTyped(weekly);
  const save = useWrite(orgSlug, () => api.operate("PATCH", "/settings", { daily_overtime_after_minutes: d, weekly_overtime_after_minutes: w, week_starts_on: start, overtime_pay_code_id: code }));
  return (
    <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); save.mutate(); }}>
      <h2 className="text-sm font-semibold">Overtime rules</h2>
      <Field label="Daily overtime after, hours (empty for none)"><input className={INPUT} inputMode="decimal" disabled={!admin} value={daily} onChange={(e) => setDaily(e.target.value)} /></Field>
      <Field label="Weekly overtime after, hours (empty for none)"><input className={INPUT} inputMode="decimal" disabled={!admin} value={weekly} onChange={(e) => setWeekly(e.target.value)} /></Field>
      <Field label="The week starts on">
        <select className={INPUT} disabled={!admin} value={start} onChange={(e) => setStart(e.target.value)}>
          {DAYS.map((name, i) => <option key={name} value={i}>{name}</option>)}
        </select>
      </Field>
      <Field label="Pay code for overtime">
        <select className={INPUT} disabled={!admin} value={code} onChange={(e) => setCode(e.target.value)}>
          <option value="">Same as the hours worked</option>
          {setup.pay_codes.filter((p) => !p.archived || p.id === code).map((p) => <option key={p.id} value={p.id}>{p.code} {p.name}</option>)}
        </select>
      </Field>
      {admin && <button type="submit" className={PRIMARY} disabled={d === undefined || w === undefined || save.isPending}>Save rules</button>}
    </form>
  );
}
