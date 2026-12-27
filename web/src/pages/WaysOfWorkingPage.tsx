// /configuration/ways-of-working: what each role calls things and what their
// forms ask for, and how the shop lays out what it prints.
import { useEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronDown, ChevronUp } from "lucide-react";
import { errorSentence, printHtmlPage, usePageTitle, usePasteImage, useToast } from "@cobblr/platform-web";
import { OWN_TEXT_PREFIX, type PrintLayout } from "@cobblr/platform-contract/print-form";
import { SCREEN_NAME, STOCK_ROLES, type RoleLayout } from "@cobblr/platform-contract/role-layout";
import { useActiveOrg } from "../auth/ActiveOrgContext";
import { api } from "../lib/api";
import type { PrintFormState } from "../lib/api/work-ways";

const INPUT = "input min-h-11 w-full min-w-0";
const BUTTON = "min-h-11 rounded-md border border-line dark:border-slate-700 px-3 text-sm disabled:opacity-50";

export function WaysOfWorkingPage() {
  usePageTitle("Ways of working");
  const { activeSlug } = useActiveOrg();
  return (
    <div className="space-y-8">
      <RoleSection key={`roles:${activeSlug}`} />
      <FormsSection key={`forms:${activeSlug}`} />
    </div>
  );
}

function RoleSection() {
  const { activeSlug } = useActiveOrg();
  const [role, setRole] = useState("stock:member");
  const [kind, setKind] = useState("");
  const layouts = useQuery({ queryKey: ["role-layouts", activeSlug], queryFn: () => api.listRoleLayouts(activeSlug), enabled: !!activeSlug });
  const kinds = useQuery({ queryKey: ["entity-kinds", activeSlug], queryFn: () => api.listEntityKinds(activeSlug), enabled: !!activeSlug });
  const instances = useQuery({ queryKey: ["instances", activeSlug], queryFn: () => api.listInstances(activeSlug), enabled: !!activeSlug });
  const defs = useQuery({ queryKey: ["platform-field-defs", activeSlug, kind, "workspace"], queryFn: () => api.listFieldDefs(activeSlug, kind, "workspace"), enabled: !!activeSlug && !!kind });
  const picked = kinds.data?.items.find((k) => k.id === kind);
  const stored = (entityKind: string, name: string): RoleLayout => layouts.data?.items.find((r) => r.role_key === role && r.entity_kind === entityKind && r.name === name)?.layout ?? {};

  const instanced = new Set((instances.data?.items ?? []).map((i) => i.module_name));
  const screens = [
    ...(instances.data?.items ?? []).map((i) => ({ id: `instance:${i.module_name}:${i.instance_name}`, label: i.display_name })),
    ...(kinds.data?.items ?? []).filter((k) => !instanced.has(k.module_name)).map((k) => ({ id: `entity_kind:${k.id}`, label: k.display_name })),
  ];

  const added = (defs.data?.items ?? []).map((d) => ({ name: d.name, label: d.display_label, added: true }));
  const builtIn = (picked?.fields ?? []).filter((f) => !added.some((a) => a.name === f.name)).map((f) => ({ name: f.name, label: f.name.replace(/_/g, " "), added: false }));

  return (
    <section className="space-y-3" aria-label="What each role sees">
      <h2 className="text-base font-semibold">What each role sees</h2>
      <p className="text-sm text-muted">These change only what that role's screens show. What is stored, what the assistant and the API read, and what anyone may do stay the same.</p>
      {(layouts.isLoading || kinds.isLoading || instances.isLoading) && <p role="status">Loading role settings…</p>}
      {[kinds, instances, defs].filter((q) => q.isError).map((q, i) => <p key={i} role="alert">{errorSentence(q.error)}</p>)}
      {layouts.isError && <p role="alert" className="text-sm text-red-600 dark:text-red-400">{errorSentence(layouts.error)}</p>}
      <label className="block text-sm max-w-sm">
        Role
        <select className={INPUT} value={role} onChange={(e) => setRole(e.target.value)}>
          <option value="all">Everyone</option>
          {STOCK_ROLES.map((r) => (
            <option key={r} value={`stock:${r}`}>{r[0]!.toUpperCase() + r.slice(1)}s</option>
          ))}
          {(layouts.data?.roles ?? []).map((r) => (
            <option key={r.id} value={`role:${r.id}`}>{r.name}</option>
          ))}
        </select>
      </label>
      <details>
        <summary className="min-h-11 cursor-pointer text-sm">Screen names</summary>
        <ul className="space-y-2">
          {layouts.isSuccess && screens.map((s) => (
            <RoleRow key={`${role}:${s.id}`} role={role} entityKind={s.id} name={SCREEN_NAME} title={s.label} added={false} stored={stored(s.id, SCREEN_NAME)} />
          ))}
        </ul>
      </details>
      <label className="block text-sm max-w-sm">
        Fields on
        <select className={INPUT} value={kind} onChange={(e) => setKind(e.target.value)}>
          <option value="">Choose a kind of record</option>
          {(kinds.data?.items ?? []).map((k) => (
            <option key={k.id} value={k.id}>{k.display_name}</option>
          ))}
        </select>
      </label>
      {kind && layouts.isSuccess && defs.isSuccess && (
        <ul className="space-y-2">
          {[...added, ...builtIn].map((f) => (
            <RoleRow key={`${role}:${kind}:${f.name}`} role={role} entityKind={kind} name={f.name} title={f.label} added={f.added} stored={stored(kind, f.name)} />
          ))}
        </ul>
      )}
    </section>
  );
}

/** One field or screen for one role. Each control saves as it is left. */
function RoleRow({ role, entityKind, name, title, added, stored }: { role: string; entityKind: string; name: string; title: string; added: boolean; stored: RoleLayout }) {
  const { activeSlug } = useActiveOrg();
  const qc = useQueryClient();
  const toast = useToast();
  const save = useMutation({
    mutationFn: (patch: Omit<Parameters<typeof api.putRoleLayout>[1], "role_key" | "entity_kind" | "name">) =>
      api.putRoleLayout(activeSlug, { role_key: role, entity_kind: entityKind, name, ...patch }),
    onSuccess: () => qc.invalidateQueries(),
    onError: (e) => toast.error(errorSentence(e)),
  });
  const changed = Object.keys(stored).length > 0;
  return (
    <li className="rounded-md border border-line dark:border-slate-700 p-2 space-y-2">
      <div className="flex flex-wrap items-end gap-2">
        <label className="block text-sm flex-1 min-w-40">
          {title}
          <input
            key={stored.label ?? ""}
            className={INPUT}
            aria-label={`${title}: what this role calls it`}
            placeholder={title}
            // DRAFT-OK: keyed on the stored value, so a change to it remounts the box
            defaultValue={stored.label ?? ""}
            onBlur={(e) => e.target.value.trim() !== (stored.label ?? "") && save.mutate({ label: e.target.value.trim() || null })}
            onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()}
          />
        </label>
        <label className="flex min-h-11 items-center gap-2 text-sm">
          <input type="checkbox" checked={stored.hidden === true} onChange={(e) => save.mutate({ hidden: e.target.checked || null })} />
          Hidden
        </label>
        {changed && (
          <button type="button" className={BUTTON} disabled={save.isPending} onClick={() => save.mutate({ reset: true })}>
            As the workspace has it
          </button>
        )}
      </div>
      {added && (
        <div className="flex flex-wrap items-end gap-2">
          <label className="flex min-h-11 items-center gap-2 text-sm">
            <input type="checkbox" checked={stored.required === true} onChange={(e) => save.mutate({ required: e.target.checked || null })} />
            Required
          </label>
          <label className="block text-sm flex-1 min-w-40">
            Starts as
            <input
              key={stored.default_value ?? ""}
              className={INPUT}
              aria-label={`${title}: what a new record starts with`}
              // DRAFT-OK: keyed on the stored value, so a change to it remounts the box
              defaultValue={stored.default_value ?? ""}
              onBlur={(e) => e.target.value !== (stored.default_value ?? "") && save.mutate({ default_value: e.target.value || null })}
              onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()}
            />
          </label>
          <label className="block text-sm w-24">
            Order
            <input
              key={stored.order ?? ""}
              className={INPUT}
              inputMode="numeric"
              aria-label={`${title}: order on the form`}
              // DRAFT-OK: keyed on the stored value, so a change to it remounts the box
              defaultValue={stored.order ?? ""}
              onBlur={(e) => {
                const said = e.target.value.trim();
                if (said === String(stored.order ?? "")) return;
                if (said && !/^-?\d+$/.test(said)) return void toast.error("Order is a whole number.");
                save.mutate({ order: said ? Number(said) : null });
              }}
              onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()}
            />
          </label>
        </div>
      )}
    </li>
  );
}

function FormsSection() {
  const { activeSlug } = useActiveOrg();
  const [id, setId] = useState("");
  const forms = useQuery({ queryKey: ["print-forms", activeSlug], queryFn: () => api.listPrintForms(activeSlug), enabled: !!activeSlug });
  const picked = forms.data?.items.find((f) => f.id === id);
  return (
    <section className="space-y-3" aria-label="Printed forms">
      <h2 className="text-base font-semibold">Printed forms</h2>
      {forms.isLoading && <p role="status">Loading printed forms…</p>}
      {forms.isError && <p role="alert" className="text-sm text-red-600 dark:text-red-400">{errorSentence(forms.error)}</p>}
      {forms.data && forms.data.items.length === 0 && <p className="text-sm text-muted">Turn on Sales, Purchases or Builds to lay out their forms.</p>}
      <div className="flex flex-wrap gap-2">
        {forms.data?.items.map((f) => (
          <button key={f.id} type="button" className={BUTTON} aria-pressed={f.id === id} onClick={() => setId(f.id)}>
            {f.label}
            {!f.standard && <span className="ml-1 text-xs text-muted">(yours)</span>}
          </button>
        ))}
      </div>
      {picked && <FormEditor key={picked.id} state={picked} />}
    </section>
  );
}

const layoutOf = (state: PrintFormState): PrintLayout => ({
  ...(state.form.title ? { title: state.form.title } : {}),
  logo_file_id: state.form.logo_file_id,
  blocks: state.form.blocks.map((b) => ({ id: b.id, on: b.on, label: b.label, ...(b.kind === "text" || b.kind === "signature" ? { text: b.text } : {}) })),
  columns: state.form.columns.map((c) => ({ id: c.id, on: c.on, label: c.label })),
});

function move<T>(list: T[], i: number, by: number): T[] {
  const next = [...list];
  const [item] = next.splice(i, 1);
  next.splice(i + by, 0, item!);
  return next;
}

function FormEditor({ state }: { state: PrintFormState }) {
  const { activeSlug } = useActiveOrg();
  const qc = useQueryClient();
  const toast = useToast();
  const [layout, setLayout] = useState<PrintLayout>(() => layoutOf(state));
  const [record, setRecord] = useState("");
  const records = useQuery({ queryKey: ["print-form-records", activeSlug, state.id], queryFn: () => api.printFormRecords(activeSlug, state.id) });
  const recordId = record || records.data?.items[0]?.id || "";
  // Typing wording redraws the preview once it pauses, not on every key.
  const [shown, setShown] = useState(layout);
  useEffect(() => {
    const t = setTimeout(() => setShown(layout), 400);
    return () => clearTimeout(t);
  }, [layout]);
  const preview = useQuery({
    queryKey: ["print-form-preview", activeSlug, state.id, recordId, shown],
    queryFn: () => api.previewPrintForm(activeSlug, state.id, recordId, shown),
    enabled: !!recordId,
  });
  const save = useMutation({
    mutationFn: (next: PrintLayout | null) => api.savePrintForm(activeSlug, state.id, next),
    onSuccess: async (_r, next) => {
      await qc.invalidateQueries({ queryKey: ["print-forms", activeSlug] });
      if (next === null) {
        const fresh = (await api.listPrintForms(activeSlug)).items.find((f) => f.id === state.id);
        if (fresh) setLayout(layoutOf(fresh));
      }
      toast.success(next ? "Saved." : "Back to the standard form.");
    },
    onError: (e) => toast.error(errorSentence(e)),
  });
  // photo-not-kept: a logo chosen from this device's files; a failed send says so and the file is still there
  const logoArea = useRef<HTMLDivElement>(null);
  usePasteImage(logoArea, { onFiles: (files: File[]) => void (files[0] && upload(files[0])) });
  const upload = async (file: File) => {
    if (!["image/png", "image/jpeg"].includes(file.type) || file.size > 1_000_000) return void toast.error("Choose a PNG or JPEG logo smaller than 1 MB.");
    try {
      const uploaded = await api.uploadFile(activeSlug, file);
      setLayout((l) => ({ ...l, logo_file_id: uploaded.id }));
    } catch (e) {
      toast.error(errorSentence(e));
    }
  };
  const block = (i: number, patch: Partial<PrintLayout["blocks"][number]>) => setLayout((l) => ({ ...l, blocks: l.blocks.map((b, j) => (j === i ? { ...b, ...patch } : b)) }));
  const column = (i: number, patch: Partial<PrintLayout["columns"][number]>) => setLayout((l) => ({ ...l, columns: l.columns.map((c, j) => (j === i ? { ...c, ...patch } : c)) }));
  const arrows = (label: string, i: number, n: number, go: (by: number) => void) => (
    <>
      <button type="button" className={BUTTON} aria-label={`Move ${label} up`} title={`Move ${label} up`} disabled={i === 0} onClick={() => go(-1)}><ChevronUp className="h-4 w-4" /></button>
      <button type="button" className={BUTTON} aria-label={`Move ${label} down`} title={`Move ${label} down`} disabled={i === n - 1} onClick={() => go(1)}><ChevronDown className="h-4 w-4" /></button>
    </>
  );
  return (
    <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
      <fieldset disabled={save.isPending} className="space-y-3 min-w-0">
        <label className="block text-sm">
          Title
          <input className={INPUT} maxLength={120} placeholder={state.label} value={layout.title ?? ""} onChange={(e) => setLayout((l) => ({ ...l, title: e.target.value }))} />
        </label>
        <div ref={logoArea}>
        <label className="block text-sm">
          Logo
          <input type="file" accept="image/png,image/jpeg" className="block w-full min-w-0 text-sm" onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ""; if (f) void upload(f); }} />
        </label>
        </div>
        {layout.logo_file_id && <button type="button" className={BUTTON} onClick={() => setLayout((l) => ({ ...l, logo_file_id: null }))}>Take the logo off</button>}
        <h3 className="text-sm font-semibold">Blocks, top to bottom</h3>
        <ul className="space-y-2">
          {layout.blocks.map((b, i) => {
            const decl = state.form.blocks.find((d) => d.id === b.id);
            const worded = b.id.startsWith(OWN_TEXT_PREFIX) || decl?.kind === "text" || decl?.kind === "signature";
            const label = b.label ?? decl?.label ?? "Wording";
            return (
              <li key={b.id} className="space-y-1 rounded-md border border-line dark:border-slate-700 p-2">
                <div className="flex flex-wrap sm:flex-nowrap items-center gap-2">
                  <input type="checkbox" aria-label={`Print ${label}`} checked={b.on} disabled={decl?.locked} onChange={(e) => block(i, { on: e.target.checked })} />
                  <input className={INPUT} aria-label={`Name of ${label}`} value={b.label ?? ""} onChange={(e) => block(i, { label: e.target.value })} />
                  {arrows(label, i, layout.blocks.length, (by) => setLayout((l) => ({ ...l, blocks: move(l.blocks, i, by) })))}
                </div>
                {worded && <textarea className="input w-full" rows={2} aria-label={`Wording of ${label}`} value={b.text ?? ""} onChange={(e) => block(i, { text: e.target.value })} />}
              </li>
            );
          })}
        </ul>
        <button type="button" className={BUTTON} onClick={() => setLayout((l) => ({ ...l, blocks: [...l.blocks, { id: `${OWN_TEXT_PREFIX}${Date.now().toString(36)}`, on: true, label: "Wording", text: "" }] }))}>
          Add your own wording
        </button>
        <h3 className="text-sm font-semibold">Table columns, left to right</h3>
        <ul className="space-y-2">
          {layout.columns.map((c, i) => {
            const decl = state.form.columns.find((d) => d.id === c.id);
            const label = c.label ?? decl?.label ?? c.id;
            return (
              <li key={c.id} className="flex flex-wrap sm:flex-nowrap items-center gap-2">
                <input type="checkbox" aria-label={`Print column ${label}`} checked={c.on} disabled={decl?.locked} onChange={(e) => column(i, { on: e.target.checked })} />
                <input className={INPUT} aria-label={`Heading of ${label}`} value={c.label ?? ""} onChange={(e) => column(i, { label: e.target.value })} />
                {arrows(label, i, layout.columns.length, (by) => setLayout((l) => ({ ...l, columns: move(l.columns, i, by) })))}
              </li>
            );
          })}
        </ul>
        <div className="flex flex-wrap gap-2">
          <button type="button" className={BUTTON} disabled={save.isPending} onClick={() => save.mutate(layout)}>Save this layout</button>
          <button type="button" className={BUTTON} disabled={save.isPending || state.standard} onClick={() => save.mutate(null)}>Back to the standard form</button>
        </div>
      </fieldset>
      <div className="space-y-2 min-w-0">
        <label className="block text-sm">
          Preview with
          <select className={INPUT} value={recordId} onChange={(e) => setRecord(e.target.value)}>
            {records.data?.items.map((r) => <option key={r.id} value={r.id}>{r.label}</option>)}
          </select>
        </label>
        {records.isPending && <p role="status">Loading preview records…</p>}
        {records.isError && <p role="alert">{errorSentence(records.error)}</p>}
        {preview.isFetching && <p role="status">Updating preview…</p>}
        {records.data?.items.length === 0 && <p className="text-sm text-muted">Add one record of this kind to preview the form.</p>}
        {preview.isError && <p role="alert" className="text-sm text-red-600 dark:text-red-400">{errorSentence(preview.error)}</p>}
        {preview.isSuccess && !preview.isFetching && shown === layout && preview.data && (
          <>
            <iframe title={`Preview of ${state.label}`} sandbox="" srcDoc={preview.data.html} className="h-[32rem] w-full rounded-md border border-line bg-white dark:bg-white" />
            <button type="button" className={BUTTON} onClick={() => printHtmlPage(preview.data!.html)}>Print this preview</button>
          </>
        )}
      </div>
    </div>
  );
}
