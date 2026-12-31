// What one wall screen may do (#10302, #10300): the owner ticks actions, each
// for named machines, and whether it may answer the room's questions. Nothing
// is ticked until they tick it, and a changed app waits for them again.
import { useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { MutationError, errorSentence, useToast } from "@cobblr/platform-web";
import type { AppScreenGrant, AppScreenRow, ScreenMachine } from "@cobblr/platform-contract/app-screen";
import { api } from "../lib/api";

/** What is allowed now, in a line. */
export function grantLine(grant: AppScreenGrant, labelOf: (actionId: string) => string): string {
  const parts = grant.actions.map((a) => `${labelOf(a.action_id)} on ${a.machines.map((m) => m.name).join(", ")}`);
  if (grant.answer) parts.push("answer questions");
  return parts.length ? `May: ${parts.join("; ")}.` : "Looks only.";
}

const has = (grant: AppScreenGrant, actionId: string, machineId: string) => grant.actions.some((a) => a.action_id === actionId && a.machines.some((m) => m.id === machineId));

/** The grant with one machine ticked or unticked for one action. */
export function toggled(grant: AppScreenGrant, actionId: string, machine: ScreenMachine): AppScreenGrant {
  const was = grant.actions.find((a) => a.action_id === actionId)?.machines ?? [];
  const machines = was.some((m) => m.id === machine.id) ? was.filter((m) => m.id !== machine.id) : [...was, machine];
  const rest = grant.actions.filter((a) => a.action_id !== actionId);
  return { ...grant, actions: machines.length ? [...rest, { action_id: actionId, machines }] : rest };
}

export function ScreenPermissions({ slug, screen, onSaved }: { slug: string; screen: AppScreenRow; onSaved: () => void }) {
  const toast = useToast();
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<AppScreenGrant>(screen.grant);
  const choices = useQuery({ queryKey: ["app-screen-choices", slug], queryFn: () => api.appScreenChoices(slug).then((r) => r.items), staleTime: 60_000, enabled: open || screen.grant.actions.length > 0 });
  const save = useMutation({
    mutationFn: (grant: AppScreenGrant) => api.setAppScreenPermissions(slug, screen.id, grant, screen.signature ?? ""),
    onSuccess: (r) => {
      toast.success(`Saved what ${screen.name} may do.`);
      setDraft(r.grant);
      setOpen(false);
    },
    // Also when refused: an app that changed meanwhile is read again.
    onSettled: onSaved,
  });
  const labelOf = (id: string) => choices.data?.find((c) => c.action_id === id)?.label ?? id;
  const waits = screen.held && (screen.code_waits || screen.grant.answer || screen.grant.actions.length > 0);
  const button = "min-h-11 rounded-lg border border-line px-3 py-1.5 text-sm dark:border-slate-600 disabled:opacity-40";
  if (!screen.signature) return null; // the app is gone: nothing to allow it

  return (
    <div className="space-y-3 text-sm">
      {waits && (
        <div role="status" className="flex flex-wrap items-center gap-3 rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-amber-900 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-200">
          <span className="min-w-0 flex-1">The app changed since you allowed this. It only looks until you allow it again.</span>
          <button type="button" className={button} disabled={save.isPending} onClick={() => save.mutate(screen.grant)}>Allow again</button>
        </div>
      )}
      <div className="flex flex-wrap items-center gap-3">
        <span className="min-w-0 flex-1 text-muted">{grantLine(screen.grant, labelOf)}</span>
        <button
          type="button"
          className={button}
          aria-expanded={open}
          onClick={() => {
            setDraft(screen.grant);
            setOpen(!open);
          }}
        >
          {open ? "Close" : "Change what it may do"}
        </button>
      </div>
      {open && (
        <form
          className="space-y-4 rounded-lg border border-line p-3 dark:border-slate-700"
          onSubmit={(e) => {
            e.preventDefault();
            save.mutate(draft);
          }}
        >
          <p className="text-muted">Anyone standing at the screen can press what you tick. It asks before it does anything but a stop or a pause.</p>
          <label className="flex min-h-11 items-center gap-2">
            <input type="checkbox" checked={draft.answer} onChange={() => setDraft({ ...draft, answer: !draft.answer })} />
            Answer questions the machines ask
          </label>
          {choices.isLoading ? (
            <p className="text-muted">Reading the machines…</p>
          ) : choices.error ? (
            <p className="text-red-700 dark:text-red-300">{errorSentence(choices.error)}</p>
          ) : !choices.data?.some((c) => c.machines.length) ? (
            // vocab-lint-ok: a connected machine, whatever kind it is
            <p className="text-muted">Nothing here can be allowed yet. It appears once a machine is connected.</p>
          ) : (
            choices.data.map((c) => (
              <fieldset key={c.action_id}>
                <legend className="font-medium">
                  {c.label}
                  {c.stops && <span className="font-normal text-muted"> · one tap, no question</span>}
                </legend>
                <div className="flex flex-wrap gap-x-5">
                  {/* A machine that is not answering keeps its row while it is ticked. */}
                  {[...c.machines, ...(draft.actions.find((a) => a.action_id === c.action_id)?.machines ?? []).filter((m) => !c.machines.some((x) => x.id === m.id))].map((m) => (
                    <label key={m.id} className="flex min-h-11 items-center gap-2">
                      <input type="checkbox" checked={has(draft, c.action_id, m.id)} onChange={() => setDraft(toggled(draft, c.action_id, m))} />
                      {m.name}
                    </label>
                  ))}
                </div>
              </fieldset>
            ))
          )}
          <button type="submit" disabled={save.isPending} className="min-h-11 rounded-lg bg-cobble-600 px-4 py-2 font-medium text-white disabled:opacity-40">
            {save.isPending ? "Saving…" : "Save"}
          </button>
        </form>
      )}
      <MutationError mutation={save} />
    </div>
  );
}
