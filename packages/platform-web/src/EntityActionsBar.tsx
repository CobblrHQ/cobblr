import { RecordRunsContext } from "./record-runs";
import { useEscapeToClose } from "./useEscapeToClose";
import { createPortal } from "react-dom";
import { BackdropLayer, PopoverLayer } from "./fixed-layers";
import { AnchoredPopover } from "./AnchoredPopover";
import { groupRecordActions } from "@cobblr/platform-contract/action-groups";
import { RecordActionProvider, RecordActionItem, RecordActionSlot, useRecordActionContributions, useShownInMenu, type RecordActionDescriptor } from "./RecordActionContributions";
import { Modal } from "./Modal";
import { useToast } from "./ToastContext";
// Generic actions bar — drop onto any entity-detail page; renders
// platform-registered + user-bound actions for the kind.

import { useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { usePlatformWeb } from "./context";
import { useInvokeEntityAction } from "./use-invoke-action";
import { ActionDescription, firstActionSentence } from "./ActionDescription";
import { ActionOutcome } from "./ActionOutcome";
import { AskCobbAbout } from "./AskCobbAbout";
import { HEADER_ACTION_IDS } from "./RecordHeaderChips";
import { DormantActionButton } from "./DormantActionButton";
import { RecordDisposition } from "./RecordDisposition";
import { RecordLoan } from "./RecordLoan";
import { useActionOff } from "./RecordActionOff";
import { RecordSharing } from "./RecordSharing";
import { RecordPublic } from "./RecordPublic";
import { SendRecords } from "./SendRecords";
import { RecordSendBack } from "./RecordSendBack";
import { RecordSuggestions } from "./RecordSuggestions";
import { RecordShareNote } from "./RecordShareNote";
import type { PlatformAction, PlatformActionBinding } from "./types";
import { errorSentence } from "./MutationError";

interface Props {
  /** What this record is called, for the "ask Cobb about it" chip. Required:
   *  a page that has not loaded the name yet passes "" and the chip waits for
   *  it, because a chip that says "this" tells Cobb and the person nothing. */
  entityLabel: string;
  children?: import("react").ReactNode;
  entityKind: string;
  entityId: string;
  className?: string;
  /** Action IDs to hide for THIS specific entity instance. The
   *  platform's `appliesTo` predicate matches at the entity-KIND level
   *  (every `inventory:part` looks alike to it), so per-instance
   *  applicability — "disassemble only on a kit, not a plain brick" —
   *  must be decided by the owning page and passed down here. */
  excludeActionIds?: string[];
  /** The page renders <RecordHeaderChips> beside the title, so the Cobb chip
   *  and the label action live up there and this strip is verbs only. */
  headerChips?: boolean;
  /** Menu defaults for a page; saved primary and pin choices take precedence. */
  overflowActionIds?: string[];
}

/** The kind's actions, as the bar reads them. A page that draws its header
 *  once the bar's answer is in waits on this, from the same cache (#7791). */
export function useRecordActions(entityKind: string) {
  const { api, orgSlug } = usePlatformWeb();
  return useQuery({
    queryKey: ["platform-actions", orgSlug, entityKind],
    queryFn: () => api.listActions(orgSlug, entityKind),
    staleTime: 60_000,
  });
}

export function EntityActionsBar({ entityKind, entityId, entityLabel, className, excludeActionIds, headerChips, overflowActionIds, children }: Props) {
  const { api, orgSlug } = usePlatformWeb();
  const { data, isLoading } = useRecordActions(entityKind);
  const rawActions = data?.items ?? [];
  const bindings = data?.bindings ?? [];
  // What an off module would add here: a door each, after the real actions.
  const dormant = (data?.dormant ?? []).filter((a) => !(excludeActionIds ?? []).includes(a.id));
  const excluded = new Set(excludeActionIds ?? []);
  // A user-invoked binding overrides the platform-registered action
  // (it carries the user's template). Suppress the raw button so we
  // don't render two side-by-side "Print label" buttons. Also drop
  // wire-only actions (user_invokable === false) — they exist for
  // wires to target on events, not to be clicked on a detail page —
  // and any action the page excluded for this instance.
  const overriddenActionIds = new Set(bindings.map((b) => b.action_id));
  const actions = rawActions.filter(
    (a) =>
      !overriddenActionIds.has(a.id) &&
      a.user_invokable !== false &&
      !excluded.has(a.id) &&
      // Already beside the title when the page has a header; showing it here
      // too would be the two-label-buttons problem this replaced.
      !(headerChips && HEADER_ACTION_IDS.has(a.id)),
  );
  // The header's Print label already runs the collection's own binding, so
  // the strip showing it too was the second identical button (#3591).
  const visibleBindings = bindings.filter(
    (b) => !excluded.has(b.action_id) && !(headerChips && HEADER_ACTION_IDS.has(b.action_id)),
  );
  // The Cobb button rides in the SAME cluster as the record's other actions,
  // and rides alone when there are none: a detail page with no actions is
  // still a record you might want to ask about, and it is the one place a
  // checkbox cannot say "this one" for you.
  const ask = headerChips || !entityLabel.trim() ? null : <AskCobbAbout kind={entityKind} id={entityId} label={entityLabel} />;
  const surface = useRecordActionContributions();
  const qc = useQueryClient();
  const toast = useToast();
  const [open, setOpen] = useState<string | null>(null);
  const [anchor, setAnchor] = useState<DOMRect | null>(null);
  const [sheet, setSheet] = useState(false);
  const [armed, setArmed] = useState<string | null>(null);
  const bar = useRef<HTMLDivElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  useEscapeToClose(!!open, panel, () => setOpen(null));
  const menuDefaults = Object.fromEntries((overflowActionIds ?? []).filter((id) => data?.pins?.[id] === undefined && data?.layout?.actions[id]?.primary === undefined).map((id) => [id, false]));
  const { primaries, menus } = groupRecordActions(surface.items, data?.layout, { ...menuDefaults, ...data?.pins });
  // A phone folds every menu into one button, so it carries every menu's badge
  // ("Actions ▾ · Vic"): a shared or lent record says so before a menu opens.
  const badges = menus.flatMap((g) => g.items.map((a) => a.badge).filter(Boolean));
  const pin = async (item: RecordActionDescriptor, pinned: boolean) => {
    try {
      await api.setRecordActionPin!(orgSlug, entityKind, item.id, pinned);
      await qc.invalidateQueries({ queryKey: ["platform-actions", orgSlug, entityKind] });
    } catch (e) { toast.error(errorSentence(e)); }
  };
  const entry = (item: RecordActionDescriptor, primary = false) => (
    <div key={item.id} className={primary ? "flex items-center gap-1" : "rounded-lg p-2 hover:bg-subtle"}>
      <div className="flex items-start gap-2">
        <div className="min-w-0 flex-1"><RecordActionSlot id={item.id} inMenu={!primary} /></div>
        {api.setRecordActionPin && <PinMenu label={item.label} pinned={primary} onPin={() => void pin(item, !primary)} />}
      </div>
      {!primary && item.description && <p className="mt-1 text-xs text-muted">{firstActionSentence(item.description)}</p>}
    </div>
  );
  // One row held while the record's actions are asked for, then the whole
  // bar at once: drawn piece by piece, the pinned actions arrived before the
  // menus and pushed Actions and Share along, and the page down a row, under a
  // finger (#7781).
  return (
    <RecordRunsContext.Provider value={data?.runs ?? null}>
    <RecordActionProvider value={surface}>
      <div ref={bar} data-testid="record-actions-bar" aria-busy={isLoading || undefined} className={`flex flex-wrap items-center gap-2 ${isLoading ? "min-h-11 sm:min-h-8 " : ""}${className ?? ""}`}>
        {!isLoading && <>
        <RecordSuggestions kind={entityKind} id={entityId} />
        <RecordShareNote kind={entityKind} id={entityId} />
        {ask}
        {visibleBindings.map((b) => <BindingButton key={`b:${b.binding_id}`} entityKind={entityKind} entityId={entityId} binding={{ ...b, description: b.description || rawActions.find((a) => a.id === b.action_id)?.description }} runNow={armed === b.action_id} onRan={() => setArmed(null)} />)}
        {children}
        {actions.map((a) => <ActionButton key={a.id} entityKind={entityKind} entityId={entityId} action={a} runNow={armed === a.id} onRan={() => setArmed(null)} />)}
        {dormant.map((a) => <DormantActionButton key={`off:${a.id}`} entityKind={entityKind} action={a} onTurnedOn={setArmed} />)}
        {data?.lifecycle && <RecordDisposition kind={entityKind} id={entityId} />}
        {data?.lendable && <RecordLoan kind={entityKind} id={entityId} />}
        <RecordSharing kind={entityKind} id={entityId} />
        <RecordPublic id={entityId} />
        <SendRecords kind={entityKind} ids={[entityId]} record />
        <RecordSendBack kind={entityKind} id={entityId} />
        {primaries.map((item) => entry(item, true))}
        {menus.map((group) => (
          <div key={group.id} className="relative hidden sm:block">
            <button type="button" data-testid="record-action-group" aria-expanded={open === group.id} aria-controls={`record-menu-${entityId}-${group.id}`} onClick={(e) => { setAnchor(e.currentTarget.getBoundingClientRect()); setOpen(open === group.id ? null : group.id); }} className="inline-flex items-center gap-1 rounded border border-line bg-surface px-3 py-1.5 text-xs text-content hover:border-accent">
              {group.label} ▾{group.items.some((a) => a.badge) && <span className="text-muted"> · {group.items.map((a) => a.badge).filter(Boolean).join(" · ")}</span>}
            </button>
            {open === group.id && anchor && createPortal(<><BackdropLayer className="z-[60]" onClick={() => setOpen(null)} /><PopoverLayer ref={panel} style={{ left: anchor.left, top: anchor.bottom + 6, width: 320 }} flipAbove={anchor.top} id={`record-menu-${entityId}-${group.id}`} role="region" aria-label={`${group.label} actions`} className="z-[61] max-h-[70vh] overflow-y-auto rounded-xl border border-line bg-surface p-1 shadow-lg">{group.items.map((item) => entry(item))}</PopoverLayer></>, document.body)}
          </div>
        ))}
        {menus.length > 0 && <button type="button" className="rounded border border-line px-3 py-1.5 text-xs text-content sm:hidden" onClick={() => { setOpen(null); setSheet(true); }}>Actions ▾{badges.length > 0 && <span className="text-muted"> · {badges.join(" · ")}</span>}</button>}
        <Modal open={sheet} onClose={() => setSheet(false)} title="Record actions" size="sm">
          {sheet && menus.map((group) => <section key={group.id} className="mb-4"><h3 className="px-2 text-sm font-medium text-content">{group.label}{group.items.some((a) => a.badge) && <span className="text-muted"> · {group.items.map((a) => a.badge).filter(Boolean).join(" · ")}</span>}</h3>{group.items.map((item) => entry(item))}</section>)}
        </Modal>
        </>}
      </div>
    </RecordActionProvider>
    </RecordRunsContext.Provider>
  );
}

/** The ⋯ beside an action: pin it to the bar, or take it off. */
function PinMenu({ label, pinned, onPin }: { label: string; pinned: boolean; onPin: () => void }) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  return (
    <>
      <button ref={trigger} type="button" aria-label={`Options for ${label}`} aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen((o) => !o)} className="shrink-0 rounded px-2 py-1 text-muted">⋯</button>
      {open && (
        <AnchoredPopover anchor={trigger} align="right" onClose={() => setOpen(false)} aria-label={`Pin ${label}`} className="w-36 rounded-lg border border-line bg-surface text-xs shadow-lg">
          <button type="button" className="block w-full p-2 text-left" onClick={() => { setOpen(false); onPin(); }}>{pinned ? "Unpin from the bar" : "Pin to the bar"}</button>
        </AnchoredPopover>
      )}
    </>
  );
}

/** Runs `go` once when `runNow` turns true: the action a door just turned on. */
function useRunOnce(runNow: boolean | undefined, go: () => void, onRan: (() => void) | undefined) {
  const ran = useRef(false);
  useEffect(() => {
    if (!runNow || ran.current) return;
    ran.current = true;
    go();
    onRan?.();
  });
}

function ActionButton({
  entityKind,
  entityId,
  action,
  runNow,
  onRan,
}: {
  entityKind: string;
  entityId: string;
  action: PlatformAction;
  runNow?: boolean;
  onRan?: () => void;
}) {
  const { run, flash, note, failure, asking, dismissFailure, pending } = useInvokeEntityAction({ entityKind, entityId });
  // One press, whether a person made it or a door that just turned the module
  // on: the same arguments either way.
  const go = () => run({ actionId: action.id, label: action.label, argsSchema: action.args_schema, invokeRoute: action.invoke_route, invokeHandler: action.invoke_handler });
  useRunOnce(runNow, go, onRan);
  const off = useActionOff(entityKind, entityId, action.id);
  const inMenu = useShownInMenu(action.id);

  return (
    <>
      <RecordActionItem id={action.id} group={action.group ?? "more"} primary={action.primary} label={action.label} description={action.description ?? ""} outcome={<ActionOutcome note={note} failure={failure} onDismiss={dismissFailure} asking={null} />}><ActionDescription description={action.description || action.label} off={off}><button
        type="button"
        onClick={(e) => {
          e.stopPropagation();
          e.preventDefault();
          go();
        }}
        disabled={pending || !!off}
        title={off ?? action.description ?? action.label}
        className={
          "rounded-md border text-xs px-2 py-1.5 transition flex items-center gap-1 disabled:cursor-not-allowed disabled:opacity-50 " +
          (flash === "ok"
            ? "border-moss-200 bg-moss-50 text-moss-600"
            : flash === "err"
            ? "border-ember-200 bg-ember-50 text-ember-600 dark:text-ember-400"
            : "border-line dark:border-slate-700 text-muted dark:text-slate-400 hover:bg-subtle dark:hover:bg-slate-800/70 hover:text-accent dark:hover:text-cobble-300")
        }
      >
        {flash === "ok" ? "done" : flash === "err" ? "err" : pending ? "…" : action.label}
      </button></ActionDescription></RecordActionItem>
      {/* In an open menu or the phone's sheet the sentence is drawn there
          (#8885); here it outlasts the menu. What a press asks stays here. */}
      <ActionOutcome note={inMenu ? null : note} failure={inMenu ? null : failure} onDismiss={dismissFailure} asking={asking} />
    </>
  );
}

function BindingButton({
  entityKind,
  entityId,
  binding,
  runNow,
  onRan,
}: {
  entityKind: string;
  entityId: string;
  binding: PlatformActionBinding;
  runNow?: boolean;
  onRan?: () => void;
}) {
  const { run, flash, note, failure, asking, dismissFailure, pending } = useInvokeEntityAction({ entityKind, entityId });
  const go = () => run({ actionId: binding.action_id, argsSchema: binding.args_schema, binding });
  useRunOnce(runNow, go, onRan);
  const off = useActionOff(entityKind, entityId, binding.action_id);
  const inMenu = useShownInMenu(binding.action_id);
  return (
    <>
      <RecordActionItem id={binding.action_id} group={binding.group ?? "more"} primary={binding.primary} label={binding.label} description={binding.description ?? ""} outcome={<ActionOutcome note={note} failure={failure} onDismiss={dismissFailure} asking={null} />}><ActionDescription description={binding.description || binding.label} off={off}><button
        type="button"
        onClick={(e) => {
          e.stopPropagation();
          e.preventDefault();
          go();
        }}
        disabled={pending || !!off}
        title={off ?? binding.label}
        className={
          "rounded-md border text-xs px-2 py-1.5 transition flex items-center gap-1 disabled:cursor-not-allowed disabled:opacity-50 " +
          (flash === "ok"
            ? "border-moss-200 bg-moss-50 text-moss-600"
            : flash === "err"
            ? "border-ember-200 bg-ember-50 text-ember-600 dark:text-ember-400"
            : "border-line dark:border-slate-700 text-muted dark:text-slate-400 hover:bg-subtle dark:hover:bg-slate-800/70 hover:text-accent dark:hover:text-cobble-300")
        }
      >
        {flash === "ok" ? "done" : flash === "err" ? "err" : pending ? "…" : binding.label}
      </button></ActionDescription></RecordActionItem>
      {/* In an open menu or the phone's sheet the sentence is drawn there
          (#8885); here it outlasts the menu. What a press asks stays here. */}
      <ActionOutcome note={inMenu ? null : note} failure={inMenu ? null : failure} onDismiss={dismissFailure} asking={asking} />
    </>
  );
}
