// A saved view as a report: the Excel file, who the view is for, and having it
// sent to yourself on a schedule.

import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ORG_ROLES, roleSatisfies } from "@cobblr/platform-contract/org-roles";
import { downloadBlob, errorSentence, Modal, useToast } from "@cobblr/platform-web";
import { api } from "../lib/api";
import type { SavedView, ViewSend } from "../lib/api/views";
import { useActiveOrg } from "../auth/ActiveOrgContext";

const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const button = "min-h-11 rounded px-4 text-sm disabled:opacity-50 sm:min-h-9";
const primary = `${button} bg-cobble-600 text-white hover:bg-cobble-700`;
const quiet = `${button} border border-line dark:border-slate-700`;

export function ViewReportButton({ slug, view }: { slug: string; view: SavedView }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" data-testid="view-report" className="inline-flex min-h-9 items-center rounded px-1.5 py-0.5 text-xs text-accent hover:bg-subtle dark:hover:bg-slate-800" onClick={() => setOpen(true)}>
        Report
      </button>
      {open && <ViewReportSheet slug={slug} view={view} onClose={() => setOpen(false)} />}
    </>
  );
}

export function ViewReportSheet({ slug, view, onClose }: { slug: string; view: SavedView; onClose: () => void }) {
  const toast = useToast();
  const qc = useQueryClient();
  const { activeOrg } = useActiveOrg();
  const curates = !!activeOrg && roleSatisfies(activeOrg.role, ["owner", "admin"]);
  const [busy, setBusy] = useState(false);
  const run = async (what: () => Promise<string | void>) => {
    setBusy(true);
    try {
      const said = await what();
      if (said) toast.success(said);
    } catch (e) {
      toast.error(errorSentence(e));
    } finally {
      setBusy(false);
    }
  };

  const [who, setWho] = useState<"everyone" | "only-me" | "roles">(view.owner_user_id ? "only-me" : view.shared_roles ? "roles" : "everyone");
  const [roles, setRoles] = useState<string[]>(view.shared_roles ?? []);
  // Owners and admins always see a shared view, so only the others are a choice.
  const choosable = ORG_ROLES.filter((r) => !roleSatisfies(r, ["owner", "admin"]));

  const send = useQuery({ queryKey: ["view-send", slug, view.id], queryFn: () => api.getViewSend(slug, view.id) });

  return (
    <Modal open onClose={onClose} title={`Report: ${view.name}`}>
      <div className="min-w-0 space-y-5 break-words text-sm" data-testid="view-report-sheet">
        <section className="space-y-2">
          <p className="text-muted">The view's columns, filter, grouping and totals, as you may read them.</p>
          <button
            type="button"
            className={primary}
            disabled={busy}
            onClick={() =>
              void run(async () => {
                const got = await api.exportViewXlsx(slug, view.id);
                downloadBlob(got.blob, got.filename);
                return got.complete ? "Excel file downloaded." : "Downloaded the first 5,000. Narrow the view to get the rest.";
              })
            }
          >
            Download Excel
          </button>
        </section>

        {curates && (
          <section className="space-y-2">
            <label className="block">
              <span className="block font-medium">Who can open this view</span>
              <select className="input mt-1 w-full" value={who} onChange={(e) => setWho(e.target.value as typeof who)}>
                <option value="everyone">Everyone in the workspace</option>
                <option value="roles">Some roles</option>
                <option value="only-me">Only me</option>
              </select>
            </label>
            {who === "roles" && (
              <div className="flex flex-wrap gap-x-4">
                {choosable.map((r) => (
                  <label key={r} className="inline-flex min-h-11 items-center gap-2 capitalize sm:min-h-9">
                    <input type="checkbox" checked={roles.includes(r)} onChange={(e) => setRoles((was) => (e.target.checked ? [...was, r] : was.filter((x) => x !== r)))} />
                    {r}
                  </label>
                ))}
                <p className="w-full text-xs text-muted">Owners and admins can always open it.</p>
              </div>
            )}
            <button
              type="button"
              className={quiet}
              disabled={busy}
              onClick={() =>
                void run(async () => {
                  // "Some roles" with none ticked is owners and admins.
                  await api.shareView(slug, view.id, who === "roles" ? (roles.length ? roles : ["admin"]) : who);
                  await qc.invalidateQueries({ queryKey: ["saved-views", slug] });
                  return "Saved.";
                })
              }
            >
              Save who can open it
            </button>
          </section>
        )}

        {send.isLoading && <p role="status">Loading your report schedule…</p>}
        {send.isError && <p role="alert" className="text-ember-600 dark:text-ember-400">{errorSentence(send.error)}</p>}
        {send.data && (
          <SendForm
            key={send.data.send?.next_at ?? "off"}
            was={send.data.send}
            busy={busy}
            onSave={(body) =>
              void run(async () => {
                await api.setViewSend(slug, view.id, body);
                await qc.invalidateQueries({ queryKey: ["view-send", slug, view.id] });
                return body.every === "off" ? "It will not be sent any more." : "Saved.";
              })
            }
            onNow={() =>
              void run(async () => {
                await api.sendViewNow(slug, view.id);
                return "Sent. It is in your notifications.";
              })
            }
          />
        )}
      </div>
    </Modal>
  );
}

function SendForm({ was, busy, onSave, onNow }: { was: ViewSend | null; busy: boolean; onSave: (body: { every: "off" | ViewSend["every"]; on_day?: number; hour?: number; time_zone?: string }) => void; onNow: () => void }) {
  const [every, setEvery] = useState<"off" | ViewSend["every"]>(was?.off ? "off" : was?.every ?? "off");
  const [onDay, setOnDay] = useState(was?.on_day ?? 1);
  const [hour, setHour] = useState(was?.hour ?? 8);
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return (
    <section className="space-y-2">
      <label className="block">
        <span className="block font-medium">Send it to me</span>
        <select
          className="input mt-1 w-full"
          value={every}
          onChange={(e) => {
            setEvery(e.target.value as typeof every);
            setOnDay(1);
          }}
        >
          <option value="off">Not on a schedule</option>
          <option value="day">Every day</option>
          <option value="week">Every week</option>
          <option value="month">Every month</option>
        </select>
      </label>
      {was?.last_error && <p role="alert" className="text-sm text-muted">{was.last_error}</p>}
      {was?.off && !was.last_error && <p className="text-xs text-muted">It came switched off with this view. Press Save schedule to turn it on.</p>}
      <p className="text-xs text-muted">Times use {was?.time_zone ?? zone}.{every === "month" && onDay > 28 ? " A shorter month uses its last day." : ""}</p>
      {every !== "off" && (
        <div className="flex flex-wrap gap-3">
          {every === "week" && (
            <label>
              <span className="block text-xs text-muted">On</span>
              <select className="input" value={onDay} onChange={(e) => setOnDay(Number(e.target.value))}>
                {DAYS.map((d, i) => <option key={d} value={i}>{d}</option>)}
              </select>
            </label>
          )}
          {every === "month" && (
            <label>
              <span className="block text-xs text-muted">Day of the month</span>
              <select className="input" value={onDay} onChange={(e) => setOnDay(Number(e.target.value))}>
                {Array.from({ length: 31 }, (_, i) => i + 1).map((d) => <option key={d} value={d}>{d}</option>)}
              </select>
            </label>
          )}
          <label>
            <span className="block text-xs text-muted">At</span>
            <select className="input" value={hour} onChange={(e) => setHour(Number(e.target.value))}>
              {Array.from({ length: 24 }, (_, i) => <option key={i} value={i}>{String(i).padStart(2, "0")}:00</option>)}
            </select>
          </label>
        </div>
      )}
      <div className="flex flex-wrap gap-2">
        <button type="button" className={quiet} disabled={busy} onClick={() => onSave(every === "off" ? { every } : { every, ...(every === "day" ? {} : { on_day: onDay }), hour, time_zone: was?.time_zone ?? zone })}>
          Save schedule
        </button>
        <button type="button" className={quiet} disabled={busy} onClick={onNow}>
          Send it now
        </button>
      </div>
    </section>
  );
}
