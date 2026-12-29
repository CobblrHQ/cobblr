import { publicFieldPublished } from "@cobblr/platform-contract/public-field-publication";
// Click a field def → this panel expands IN PLACE under the row. Shows full
// context (kind, type, position, origin), edits the label, whether it is
// required, its choices and its type, and deletes via a confirm. The key
// (`name`) does not change: it is what templates, the API and every stored
// value are keyed on. A type change leaves stored values where they are and
// shows first which of them would not fit the new type.
//
// A DRAWER, NOT A MODAL, on purpose. A modal is right for one decision you
// finish and dismiss; this is a list you browse, opening several fields in a
// row to compare or tidy them. An overlay blanked the list behind it and threw
// away your scroll position on every open/close (reported 2026-07-18). See
// docs/architecture/ui-conventions.md — "overlay or in place".

import { errorSentence } from "@cobblr/platform-web";
import { useEffect, useState } from "react";
import { withArticle } from "@cobblr/platform-contract/plural";
import { useQuery } from "@tanstack/react-query";
import { useBundleDetail } from "./useBundleDetail";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "react-router-dom";
import { Trash2, X } from "lucide-react";
import { ApiError, api, type PlatformFieldDef } from "../lib/api";
import { changeWorkspaceShape, useToast, useConfirm, WorkspaceLink } from "@cobblr/platform-web";
import { RETYPEABLE_FIELD_TYPES } from "@cobblr/platform-contract/field-vocabulary";
import { ChoicesInput, LearnsToggle } from "./ChoicesInput";

interface Props {
  onClose: () => void;
  slug: string;
  fieldDef: PlatformFieldDef | null;
  /** Human name of the SCOPE this def is attached to ("All physical items"),
   *  when it's scoped to a class of kinds rather than one kind. The caller
   *  resolves it — the scope vocabulary is served by the API. */
  scopeLabel?: string | null;
}

export function FieldDefDetail({ onClose, slug, fieldDef, scopeLabel }: Props) {
  const navigate = useNavigate();
  const publicPages = useQuery({ queryKey: ["public-pages", slug], queryFn: () => api.listPublicPages(slug), enabled: !!fieldDef });
  const publicSurfaces = useQuery({ queryKey: ["surfaces", slug], queryFn: () => api.listSurfaces(slug), enabled: !!fieldDef });
  const doors = [...(publicPages.data?.items ?? []), ...(publicSurfaces.data?.items ?? [])];
  const portalFields = useQuery({ queryKey: ["publication-fields", slug, "portal"], queryFn: () => api.publicationFields(slug, "portal"), enabled: !!fieldDef });
  const calendarFields = useQuery({ queryKey: ["publication-fields", slug, "calendar"], queryFn: () => api.publicationFields(slug, "calendar"), enabled: !!fieldDef });
  const extraDoors = [portalFields.data, calendarFields.data].filter((door) => door?.exists);
  const publicationReady = [publicPages, publicSurfaces, portalFields, calendarFields].every((query) => query.isSuccess);
  const notPublished = publicationReady && !!fieldDef && doors.length + extraDoors.length > 0
    && doors.every((door) => !Object.keys(door.published_fields ?? {}).some((kind) => (!fieldDef.entity_kind || fieldDef.entity_kind === kind) && publicFieldPublished(door.published_fields, kind, fieldDef.name, fieldDef.id)))
    && extraDoors.every((door) => !door?.fields.some((f) => (!fieldDef.entity_kind || f.kind === fieldDef.entity_kind) && f.name === fieldDef.name && f.published));

  const bundleDetail = useBundleDetail(slug);
  const qc = useQueryClient();
  const toast = useToast();
  const confirm = useConfirm();

  // Choices are editable AFTER the fact: they're suggestions stored as free text,
  // so adding or removing one can never orphan a saved value. (Renaming the field
  // or changing its type still isn't offered — those WOULD strand metadata.)
  // The list the workspace has: a bundle's field carries the bundle's own in
  // `choices` and the workspace's in `effective_choices`, and saving from the
  // bundle's would drop what was added before.
  const savedChoices = fieldDef?.effective_choices ?? fieldDef?.choices ?? [];
  const [choices, setChoices] = useState<string[]>(savedChoices);
  const savedKey = JSON.stringify(savedChoices);
  useEffect(() => {
    setChoices(savedChoices);
  }, [fieldDef?.id, savedKey]);
  const choicesDirty = JSON.stringify(choices) !== JSON.stringify(savedChoices);

  const saveChoices = useMutation({
    mutationFn: () =>
      changeWorkspaceShape(qc, slug, () =>
        api.updateFieldDef(slug, fieldDef!.id, {
          // null clears the dropdown back to a plain text box.
          choices: choices.length ? choices : null,
        }),
      ),
    onSuccess: () => {
      toast.success(
        choices.length ? "Choices updated." : "Dropdown removed. It's a plain text box now.",
      );
    },
    onError: (e: unknown) =>
      toast.error(errorSentence(e, "Couldn't save choices.")),
  });

  // Label and Required: plain edits of the definition. Type: offered where a
  // field holds a plain value, behind a preview of what would not fit.
  const shownLabel = fieldDef?.effective_label ?? fieldDef?.display_label ?? "";
  const [label, setLabel] = useState(shownLabel);
  useEffect(() => setLabel(shownLabel), [fieldDef?.id, shownLabel]);
  const [retypeTo, setRetypeTo] = useState<string | null>(null);
  useEffect(() => setRetypeTo(null), [fieldDef?.id, fieldDef?.type]);
  const patch = useMutation({
    mutationFn: (body: Partial<PlatformFieldDef>) => changeWorkspaceShape(qc, slug, () => api.updateFieldDef(slug, fieldDef!.id, body)),
    onSuccess: (_d, body) => {
      if (body.type) setRetypeTo(null);
      toast.success(body.type ? `It is ${withArticle(TYPE_WORDS[body.type] ?? body.type)} field now.` : "Saved.");
    },
    onError: (e: unknown) => toast.error(errorSentence(e, "Couldn't save the field.")),
  });
  const preview = useQuery({
    queryKey: ["field-retype-preview", slug, fieldDef?.id, retypeTo],
    queryFn: () => api.retypePreview(slug, fieldDef!.id, retypeTo!),
    enabled: !!fieldDef && !!retypeTo,
  });
  const retypeable = !!fieldDef && RETYPEABLE.includes(fieldDef.type) && !fieldDef.bundle_id;

  const remove = useMutation({
    mutationFn: () => changeWorkspaceShape(qc, slug, () => api.deleteFieldDef(slug, fieldDef!.id)),
    onSuccess: () => {
      const gone = fieldDef!;
      toast.action(`${gone.effective_label ?? gone.display_label} deleted.`, {
        actionLabel: "Undo",
        duration: 10000,
        // UNDO: restores the field this run deleted, with its values; a deleted field cannot be edited since
        onAction: () => {
          void changeWorkspaceShape(qc, slug, () => api.restoreFieldDef(slug, gone))
            .then(() => toast.success(`${gone.effective_label ?? gone.display_label} is back, with its values.`))
            .catch((e: unknown) => toast.error(e instanceof ApiError ? `Could not put it back: ${errorSentence(e)}` : "Could not put it back."));
        },
      });
      onClose();
    },
    onError: (e: unknown) => {
      toast.error(errorSentence(e, "Couldn't delete field."));
    },
  });

  async function handleDelete() {
    if (!fieldDef) return;
    const ok = await confirm({
      title: `Delete ${shownLabel}?`,
      message: `The field goes from every form and list. What your records already hold in it is kept, and shows again if you bring the field back. Undo, right after, puts it back as it was.`,
      confirmLabel: "Delete field",
      destructive: true,
    });
    if (ok) remove.mutate();
  }

  if (!fieldDef) return null;

  return (
    <div
      data-testid="field-detail"
      className="mt-1 mb-2 rounded-lg border border-line dark:border-slate-700 bg-subtle/40 dark:bg-slate-800/30 p-3"
    >
      <div className="flex items-start justify-between gap-2 mb-3">
        <div className="min-w-0">
          <div className="text-sm font-medium text-content dark:text-mortar-100 truncate">
            {shownLabel}
          </div>
          <div className="text-[11px] font-mono text-faint dark:text-slate-500 truncate">
            {scopeLabel ?? fieldDef.entity_kind} · {fieldDef.name}
          </div>
        </div>
        <button
          title="Collapse field details"
          type="button"
          onClick={onClose}
          aria-label="Collapse field details"
          className="shrink-0 p-1 rounded text-faint hover:text-content dark:hover:text-mortar-100 hover:bg-subtle dark:hover:bg-slate-800 transition"
        >
          <X size={14} />
        </button>
      </div>
      <div className="space-y-4">
        {notPublished && <p className="text-sm text-muted">Not on your public pages. <WorkspaceLink slug={slug} to="/configuration/sharing" onClick={onClose} className="text-accent hover:underline">Review public pages</WorkspaceLink></p>}
        <dl className="grid grid-cols-2 gap-2 text-xs">
          <Row label={scopeLabel ? "Applies to" : "Entity kind"}>
            <code className="font-mono text-accent dark:text-cobble-300">
              {scopeLabel ?? fieldDef.entity_kind}
            </code>
          </Row>
          <Row label="Field name">
            <code className="font-mono text-accent dark:text-cobble-300">
              {fieldDef.name}
            </code>
          </Row>
          <Row label="Type">
            {retypeable ? (
              <select
                aria-label="Type"
                value={retypeTo ?? fieldDef.type}
                onChange={(e) => setRetypeTo(e.target.value === fieldDef.type ? null : e.target.value)}
                className="input !py-0.5 sm:!text-xs !w-auto"
              >
                {RETYPEABLE.map((t) => (
                  <option key={t} value={t}>{TYPE_WORDS[t]}</option>
                ))}
              </select>
            ) : (
              <span className="uppercase tracking-widest text-[10px] text-muted">
                {fieldDef.type}
              </span>
            )}
          </Row>
          <Row label="Required">
            {fieldDef.type === "computed" ? (
              "no"
            ) : (
              <label className="inline-flex items-center gap-1.5 cursor-pointer">
                <input
                  type="checkbox"
                  checked={fieldDef.required}
                  disabled={patch.isPending}
                  onChange={(e) => patch.mutate({ required: e.target.checked })}
                  className="accent-cobble-500"
                />
                {fieldDef.required ? "yes" : "no"}
              </label>
            )}
          </Row>
          <Row label="Private">
            <label className="inline-flex items-start gap-1.5 cursor-pointer" title="Kept out of every share and public page unless it shows private notes">
              <input
                type="checkbox"
                checked={fieldDef.private === true}
                disabled={patch.isPending}
                onChange={(e) => patch.mutate({ private: e.target.checked })}
                className="mt-0.5 accent-cobble-500"
                data-testid="field-private"
              />
              <span>
                {fieldDef.private ? "yes" : "no"}
                <span className="block text-[10px] text-faint dark:text-slate-500">Never shared with anyone or shown on a public page unless that share shows private notes.</span>
              </span>
            </label>
          </Row>
          <Row label="Position">{fieldDef.position}</Row>
          <Row label="Origin">
            {fieldDef.bundle_id ? (
              <span className="text-accent dark:text-cobble-300">bundled</span>
            ) : (
              <span className="text-muted">user-authored</span>
            )}
          </Row>
          {fieldDef.renderer && (
            <Row label="Renderer">
              <span className="uppercase tracking-widest text-[10px] text-accent dark:text-cobble-300">
                {fieldDef.renderer}
              </span>
            </Row>
          )}
          {fieldDef.unit && (
            <Row label="Unit">
              <span className="font-mono text-accent dark:text-cobble-300">{fieldDef.unit}</span>
            </Row>
          )}
        </dl>

        <div>
          <label className="block uppercase tracking-widest text-[10px] text-faint mb-1" htmlFor={`label-${fieldDef.id}`}>
            Label
          </label>
          <div className="flex gap-2">
            <input id={`label-${fieldDef.id}`} value={label} onChange={(e) => setLabel(e.target.value)} className="input sm:!text-sm flex-1 min-w-0" />
            {label.trim() !== shownLabel && label.trim() !== "" && (
              <button
                type="button"
                onClick={() => patch.mutate({ display_label: label.trim() })}
                disabled={patch.isPending}
                className="shrink-0 rounded-md bg-cobble-600 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-cobble-500 transition disabled:opacity-50"
              >
                Save label
              </button>
            )}
          </div>
          <p className="mt-1 text-[10px] text-faint">The key stays <code className="font-mono">{fieldDef.name}</code>: templates, the API and saved values use it.</p>
        </div>

        {retypeTo && (
          <div role="status" className="rounded-md border border-amber-300 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/30 p-3 text-xs text-amber-900 dark:text-amber-200 space-y-2">
            {preview.isLoading ? (
              <p>Reading the values it holds…</p>
            ) : preview.data ? (
              <>
                <p>
                  Change {shownLabel} to {withArticle(TYPE_WORDS[retypeTo] ?? retypeTo)} field?{" "}
                  {preview.data.wontFit === 0
                    ? `All ${preview.data.checked} values it holds fit.`
                    : `${preview.data.wontFit} of ${preview.data.checked} values it holds will not fit, and stay as they are until someone changes them.`}
                  {!preview.data.complete && preview.data.checked > 0 ? " (Only the first 5,000 records were read.)" : ""}
                </p>
                {preview.data.examples.length > 0 && (
                  <ul className="list-disc pl-5">
                    {preview.data.examples.map((e) => (
                      <li key={e.id}>
                        {e.title}: <code className="font-mono">{String(e.value)}</code>
                      </li>
                    ))}
                  </ul>
                )}
                {preview.data.drops.length > 0 && <p>It loses {preview.data.drops.join(" and ")}.</p>}
                <div className="flex gap-2">
                  <button
                    type="button"
                    onClick={() => patch.mutate({ type: retypeTo as PlatformFieldDef["type"] })}
                    disabled={patch.isPending}
                    className="rounded-md bg-cobble-600 px-2.5 py-1 font-medium text-white hover:bg-cobble-500 transition disabled:opacity-50"
                  >
                    Change to {TYPE_WORDS[retypeTo]}
                  </button>
                  <button type="button" onClick={() => setRetypeTo(null)} className="px-2 py-1 text-muted hover:text-content">
                    Keep it {TYPE_WORDS[fieldDef.type] ?? fieldDef.type}
                  </button>
                </div>
              </>
            ) : (
              <p>{preview.error instanceof ApiError ? preview.error.message : "Couldn't read the values it holds."}</p>
            )}
          </div>
        )}

        {(fieldDef.type === "number" || fieldDef.type === "money") && (
          <label className="block">
            <span className="block uppercase tracking-widest text-[10px] text-faint mb-1">In group totals</span>
            <select
              aria-label="In group totals"
              className="input"
              value={fieldDef.aggregate ?? "sum"}
              disabled={patch.isPending}
              onChange={(e) => patch.mutate({ aggregate: e.target.value as "sum" | "per_unit" | "none" })}
            >
              <option value="sum">Add up (a count, an amount spent)</option>
              <option value="per_unit">Per item, times the count (length per ball, price each)</option>
              <option value="none">Don't total (a year, a size, a rating)</option>
            </select>
          </label>
        )}
        {fieldDef.type === "text" && (
          <div>
            <div className="uppercase tracking-widest text-[10px] text-faint mb-1">
              Choices
              <span className="ml-2 normal-case tracking-normal text-faint dark:text-slate-600">
                {choices.length ? "renders as a dropdown" : "empty = a plain text box"}
              </span>
            </div>
            <ChoicesInput
              value={choices}
              onChange={setChoices}
              placeholder="e.g. FB Marketplace, Gift, Bought new"
            />
            <LearnsToggle def={fieldDef} disabled={patch.isPending} onChange={(on) => patch.mutate({ learns: on })} />
            {choicesDirty && (
              <div className="mt-2 flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={() => saveChoices.mutate()}
                  disabled={saveChoices.isPending}
                  className="rounded-md bg-cobble-600 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-cobble-500 transition disabled:opacity-50"
                >
                  {saveChoices.isPending ? "Saving…" : "Save choices"}
                </button>
                <button
                  type="button"
                  onClick={() => setChoices(savedChoices)}
                  className="text-[11px] text-muted hover:text-content dark:hover:text-mortar-100 transition"
                >
                  Revert
                </button>
                {/* Changing the list can't strand a saved value: it's stored as
                    free text, and an unlisted value still renders (as "legacy"). */}
                <span className="text-[10px] text-faint">
                  Safe to change - values already saved are kept either way.
                </span>
              </div>
            )}
          </div>
        )}

        <div className="p-3 rounded-md bg-subtle dark:bg-slate-800/70 text-xs text-content dark:text-mortar-200">
          <div className="uppercase tracking-widest text-[10px] text-faint mb-1">
            Where it appears
          </div>
          {scopeLabel ? (
            <>
              Renders on <strong>{scopeLabel.toLowerCase()}</strong>  - every kind that
              qualifies today, and any you add later. Editing or deleting it here
              changes it <em>everywhere</em> it appears. To change it on just one
              kind, add a field with the same name{" "}
              <code className="font-mono text-accent">{fieldDef.name}</code> to that
              kind; the more specific one wins.
            </>
          ) : (
            <>
              Renders on every <code className="font-mono text-accent">{fieldDef.entity_kind}</code>{" "}
              detail page under a <em>custom fields</em> section, and the value is
              accessible in templates as{" "}
              <code className="font-mono text-accent">{`{{${fieldDef.name}}}`}</code>.
            </>
          )}
        </div>

        <div className="flex items-center justify-between pt-3 border-t border-line dark:border-slate-700">
          {fieldDef.bundle_id ? (
            <button
              type="button"
              onClick={() => {
                // Opens ON TOP of this modal (it portals to body) instead of
                // navigating to the bundles page - house rule: a modal shows up
                // on the page it was invoked from, and leaving would throw away
                // whatever the user was doing there.
                if (fieldDef.bundle_external_id) bundleDetail.open(fieldDef.bundle_external_id);
                else navigate("/bundles");
              }}
              className="text-[10px] uppercase tracking-widest text-accent hover:underline"
            >
              part of {fieldDef.bundle_name ?? "a bundle"}  - manage the bundle →
            </button>
          ) : (
            <button
              onClick={handleDelete}
              disabled={remove.isPending}
              className="text-[10px] uppercase tracking-widest text-faint hover:text-ember-500 transition flex items-center gap-1"
            >
              <Trash2 size={11} /> delete field
            </button>
          )}
          <button
            onClick={onClose}
            className="px-3 py-1.5 rounded-md text-sm font-medium text-content dark:text-slate-300 hover:bg-subtle dark:hover:bg-slate-800 transition"
          >
            Collapse
          </button>
        </div>
      </div>
      {bundleDetail.element}
    </div>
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

/** The types a field can change between (the contract's list). */
const RETYPEABLE: readonly string[] = RETYPEABLE_FIELD_TYPES;
const TYPE_WORDS: Record<string, string> = {
  text: "text",
  number: "number",
  measure: "measured value",
  money: "money",
  boolean: "yes/no",
  date: "date",
  url: "link",
  richtext: "rich text",
  address: "address",
};
