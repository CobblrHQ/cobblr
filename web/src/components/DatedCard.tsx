// Everything dated in one collection, as one card: overdue, a Today line,
// then what is coming up (lib/attention-cards.ts composes it from the feed).
//
// Each row finishes the job where it is. Something that goes off offers Used
// up, Tossed and Still good (+3 days); a task is ticked; anything else opens.
// A finished row leaves the card at once, with Undo on the toast, because
// "Open" on every row sent a person to the record to do one tap there and
// back again, 22 times (the owner, 2026-09-28). A stale backlog can be
// cleared in one go, behind a confirm, as used up or as tossed. Past
// STALE_DAYS late "+3 days" is no answer, so a stale row leads with the likely
// one: used up (the owner, 2026-11-04: most of 26 were eaten).
import { lazy, Suspense, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { ArrowRight, CheckCircle2, ChevronDown } from "lucide-react";
import { undoStepsOf, useConfirm, useRunAction, useRunIssuedUndo, useToast, type ActionRun } from "@cobblr/platform-web";
import { api, type AttentionFeedItem } from "../lib/api";
import { datedCounts, type DatedCardModel, type DatedGroup } from "../lib/attention-cards";
import { useDetailRoute } from "../lib/useDetailRoute";
import { countOf } from "@cobblr/platform-contract/plural";
import { STALE_DAYS } from "@cobblr/platform-contract/day";
import { useClearExpired } from "./ClearExpired";
import { errorSentence } from "@cobblr/platform-web";
// The merge sheet loads when it is opened (#4945).
const DuplicateRecordsSheet = lazy(() => import("../pages/DuplicateRecordsSheet").then((m) => ({ default: m.DuplicateRecordsSheet })));

type Entry = NonNullable<AttentionFeedItem["entries"]>[number];
/** An action's way back: the invoke route answers a list of steps, run in
 *  order (a single step is accepted too). */
type UndoStep = { action_id: string; undo_id?: string; args?: Record<string, unknown> };
const undoSteps = (u: unknown): UndoStep[] => (Array.isArray(u) ? u : u ? [u] : []).filter((s): s is UndoStep => !!s && typeof (s as UndoStep).action_id === "string");

type Finish = NonNullable<NonNullable<AttentionFeedItem["collection"]>["finish"]>[number];

// VOCAB-ENUMERATION OK: a short button word and a toast line for each thing a
// declared finishing verb can do; the verbs themselves come from the feed.
const WORDS: Record<Finish["finishes"], { button: string; done: string }> = {
  used: { button: "Used up", done: "Used up" },
  discarded: { button: "Tossed", done: "Tossed" },
  "still-good": { button: "+3 days", done: "Still good for 3 more days" },
};

export function DatedCard({ slug, card }: { slug: string; card: DatedCardModel }) {
  const [open, setOpen] = useState(false);
  const [gone, setGone] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState<string | null>(null);
  // PRESS-ARGS: the finishing verbs (used up, tossed, still good) require nothing; the card adds its timezone.
  const runAction = useRunAction();
  const toast = useToast();
  const pressUndo = useRunIssuedUndo();
  const confirm = useConfirm();
  const routeFor = useDetailRoute(slug);
  const clearExpired = useClearExpired(slug, card.collection.key, card.collection.clear?.action_id);
  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const { collection } = card;
  // Two of these rows for one thing ("Roma Tomatoes" and "Tomatoes Roma",
  // filed days apart) is the same question twice. The pairs come from the
  // one duplicate rule (core-scan duplicates), offered here, where they were
  // seen, rather than only on the scan page.
  const [merging, setMerging] = useState(false);
  const dupes = useQuery({
    queryKey: ["scan-duplicates", slug],
    queryFn: () => api.scanDuplicates(slug),
    enabled: open,
    staleTime: 60_000,
    retry: false,
  });
  const here = new Set([
    ...[card.overdue, card.today, card.upcoming].flatMap((g) => (g?.entries ?? []).map((e) => e.record?.id ?? e.id)),
    ...(card.overdue?.all_ids ?? []),
  ]);
  const pairs = (dupes.data?.pairs ?? []).filter((p) => p.kind === collection.key && (here.has(p.a.id) || here.has(p.b.id)));
  const late = card.collection.due === "window" ? "Past its best" : "Overdue";
  const tone = card.overdue
    ? "border-red-300 dark:border-red-800 bg-red-50/70 dark:bg-red-950/20"
    : card.today
      ? "border-amber-300 dark:border-amber-800 bg-amber-50/70 dark:bg-amber-950/20"
      : "border-line dark:border-slate-700 bg-surface dark:bg-slate-900";
  const hide = (id: string, on: boolean) =>
    setGone((g) => {
      const next = new Set(g);
      if (on) next.add(id);
      else next.delete(id);
      return next;
    });

  const finishes = collection.finish ?? [];
  const bulk = finishes.filter((f) => f.finishes === "used" || f.finishes === "discarded");
  const finish = async (e: Entry, f: Finish) => {
    const rec = e.record;
    if (!rec) return;
    setBusy(`${e.id}:${f.action_id}`);
    try {
      const run: ActionRun = await runAction({ actionId: f.action_id, entityKind: rec.kind, entityId: rec.id, args: { timezone } }, { undo: "shown-here" });
      hide(e.id, true);
      const undo = undoSteps(run.undo);
      toast.action(`${WORDS[f.finishes].done}: ${rec.name}`, {
        actionLabel: "Undo",
        duration: 8000,
        onAction: async () => {
          for (const step of undo) await runAction({ actionId: step.action_id, entityKind: rec.kind, entityId: rec.id, undo_id: step.undo_id, args: step.args ?? {} }, { undo: "is-undo" });
          hide(e.id, false);
        },
      });
    } catch (err) {
      toast.error(errorSentence(err));
    } finally {
      setBusy(null);
    }
  };

  const tick = async (e: Entry) => {
    const task = e.action?.task;
    if (!task) return;
    setBusy(`${e.id}:task`);
    try {
      const done = await api.request<{ undo?: unknown }>("PATCH", `/orgs/${slug}/modules/projects/tasks/${task}`, { status: "done" });
      hide(e.id, true);
      if (!undoStepsOf(done?.undo).length) return void toast.success(`Done: ${e.record?.name ?? e.title}`);
      toast.action(`Done: ${e.record?.name ?? e.title}`, {
        actionLabel: "Undo",
        duration: 8000,
        // The way back the server issued: the status the task had, refused
        // over a teammate's status since (#9424).
        onAction: async () => {
          const refused = await pressUndo(done.undo);
          if (refused) return void toast.error(refused);
          hide(e.id, false);
        },
      });
    } catch (err) {
      toast.error(errorSentence(err));
    } finally {
      setBusy(null);
    }
  };

  const finishAll = async (f: Finish) => {
    const ids = (card.overdue?.all_ids ?? []).filter((id) => !gone.has(id));
    const kind = card.overdue?.entries?.[0]?.record?.kind;
    if (!kind || ids.length === 0) return;
    // Where the collection goes off, one step ends every unit of every lot past
    // its date, in one transaction with one Undo (the per-record loop below
    // ended one unit each, and a dropped connection left it half done).
    if (collection.clear) {
      setBusy(`all:${f.finishes}`);
      const cleared = await clearExpired({ partIds: ids }, f.finishes === "used" ? "used" : "spoiled");
      setBusy(null);
      for (const id of cleared) hide(id, true);
      return;
    }
    const verb = f.finishes === "used" ? "used up" : "tossed";
    const ok = await confirm({
      title: `Mark all ${ids.length} as ${verb}?`,
      message:
        f.finishes === "used"
          ? `Every ${late.toLowerCase()} item in ${collection.label} is recorded as used up, one each. Each one's record keeps its history.`
          : `Every ${late.toLowerCase()} item in ${collection.label} is recorded as thrown out, one each. Each one's record keeps its history.`,
      confirmLabel: f.finishes === "used" ? `Used up ${ids.length}` : `Toss ${ids.length}`,
      destructive: f.finishes === "discarded",
    });
    if (!ok) return;
    setBusy(`all:${f.finishes}`);
    let done = 0;
    // One Undo for the whole batch, never one toast per record (#5812).
    const back: Array<{ id: string; steps: ReturnType<typeof undoSteps> }> = [];
    for (const id of ids) {
      try {
        const run = await runAction({ actionId: f.action_id, entityKind: kind, entityId: id, args: { timezone } }, { undo: "shown-here" });
        back.push({ id, steps: undoSteps(run.undo) });
        hide(id, true);
        done++;
      } catch {
        /* the count below says how many did not go */
      }
    }
    setBusy(null);
    const undoAll = async () => {
      for (const b of back) {
        for (const step of b.steps) await runAction({ actionId: step.action_id, entityKind: kind, entityId: b.id, undo_id: step.undo_id, args: step.args ?? {} }, { undo: "is-undo" });
        hide(b.id, false);
      }
    };
    const offer = back.some((b) => b.steps.length) ? { actionLabel: "Undo", onAction: undoAll } : undefined;
    const word = verb.charAt(0).toUpperCase() + verb.slice(1);
    if (done === ids.length) toast.success(`${word} ${done}.`, offer);
    else toast.error(`${word} ${done} of ${ids.length}; the rest are still here.`);
  };

  const row = (e: Entry, overdue: boolean) => {
    const to = e.record ? routeFor(e.record.kind, e.record.id) : null;
    const name = e.record?.name ?? e.title;
    const stale = overdue && (e.days_late ?? 0) >= STALE_DAYS;
    const rowFinishes = stale ? finishes.filter((f) => f.finishes !== "still-good") : finishes;
    // Say what the number counts: "73d ago" did not.
    const when = overdue && (e.days_late ?? 0) > 1 ? `${late.toLowerCase()} ${e.days_late} days` : e.when;
    return (
      <li key={e.id} className="flex items-center gap-2 pl-9 pr-3 py-1.5 text-[13px]" data-testid="dated-entry">
        {e.action?.task && (
          <button
            aria-label="Mark done"
            type="button"
            onClick={() => void tick(e)}
            disabled={busy !== null}
            title="Mark done"
            className="shrink-0 w-4 h-4 rounded border border-line dark:border-slate-600 hover:border-accent hover:bg-accent/10 transition flex items-center justify-center"
          >
            <CheckCircle2 size={11} className="hover-reveal text-accent" />
          </button>
        )}
        {/* The name over when, as ONE tap target: on a phone the link is
            44px tall, and a when below it sat a finger's height under the
            name and off the buttons' line. */}
        {(() => {
          const lines = (
            <>
              <span data-testid="dated-name" className="truncate text-content dark:text-mortar-100">{name}</span>
              {when && (
                <span data-testid="dated-when" className={"text-[11px] " + (overdue ? "text-ember-600 dark:text-ember-400" : "text-muted dark:text-slate-400")}>
                  {when}
                </span>
              )}
            </>
          );
          return to ? (
            <Link to={to} className="flex-1 min-w-0 flex flex-col justify-center leading-tight hover:text-accent">
              {lines}
            </Link>
          ) : (
            <span className="flex-1 min-w-0 flex flex-col justify-center leading-tight">{lines}</span>
          );
        })()}
        {rowFinishes.length > 0 && e.record && (
          <span className="shrink-0 flex items-center gap-1">
            {rowFinishes.map((f) => (
              <button
                key={f.action_id}
                title={f.label}
                type="button"
                onClick={() => void finish(e, f)}
                disabled={busy !== null}
                data-lead={stale && f.finishes === "used" ? "true" : undefined}
                className={
                  "rounded border px-1.5 py-0.5 text-[11px] font-medium transition disabled:opacity-50 " +
                  (stale && f.finishes === "used"
                    ? "border-accent bg-accent/10 text-accent hover:bg-accent/20"
                    : "border-line dark:border-slate-600 text-content dark:text-mortar-100 hover:border-accent hover:text-accent")
                }
              >
                {busy === `${e.id}:${f.action_id}` ? "…" : WORDS[f.finishes].button}
              </button>
            ))}
          </span>
        )}
      </li>
    );
  };

  const group = (g: DatedGroup | null, heading: string, overdue: boolean) => {
    if (!g) return null;
    const shown = (g.entries ?? []).filter((e) => !gone.has(e.id));
    const more = g.count - (g.entries ?? []).length;
    return (
      <div>
        <div className="flex items-center gap-2 pl-9 pr-3 pt-2 pb-1 text-[10px] uppercase tracking-widest text-faint dark:text-slate-500">
          <span>{heading}</span>
        </div>
        {overdue && bulk.length > 0 && (card.overdue?.all_ids?.length ?? 0) > 1 && (
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 pl-9 pr-3 pb-1 text-[12px]" data-testid="dated-bulk">
            {bulk.map((f) => (
              <button
                key={f.action_id}
                type="button"
                onClick={() => void finishAll(f)}
                disabled={busy !== null}
                className={"hover:underline disabled:opacity-50 " + (f.finishes === "discarded" ? "text-ember-700 dark:text-ember-400" : "text-accent")}
              >
                {busy === `all:${f.finishes}` ? (f.finishes === "used" ? "Marking…" : "Tossing…") : `Mark all ${card.overdue!.all_ids!.filter((id) => !gone.has(id)).length} as ${f.finishes === "used" ? "used up" : "tossed"}`}
              </button>
            ))}
          </div>
        )}
        <ul className="divide-y divide-line/40 dark:divide-slate-800/40">{shown.map((e) => row(e, overdue))}</ul>
        {more > 0 && (
          <Link to={collection.route} className="block pl-9 pr-3 py-1 text-[11px] text-muted hover:text-accent">
            +{more} more
          </Link>
        )}
      </div>
    );
  };

  return (
    <li data-testid="dated-card">
      <div className={`rounded-lg border text-sm transition ${tone}`}>
        <div className="flex items-center gap-3 px-3 py-2 group">
          <button type="button" onClick={() => setOpen((o) => !o)} className="flex-1 min-w-0 flex items-center gap-3 text-left" aria-expanded={open}>
            <span className="shrink-0">{card.overdue ? "⏰" : card.today ? "📆" : "📅"}</span>
            <span className="min-w-0 text-content dark:text-mortar-100">
              <strong>{collection.label}</strong>
              <span className="text-faint dark:text-slate-400"> · {datedCounts(card)}</span>
            </span>
          </button>
          <button title={open ? "Collapse" : "Expand"} type="button" onClick={() => setOpen((o) => !o)} className="shrink-0" aria-label={open ? "Collapse" : "Expand"}>
            <ChevronDown size={13} className={"text-faint transition-transform " + (open ? "rotate-180" : "")} />
          </button>
        </div>
        {open && (
          <div className="border-t border-line/60 dark:border-slate-700/60 pb-1.5">
            {pairs.length > 0 && (
              <div className="flex items-center gap-2 mx-3 mt-2 mb-1 rounded border border-amber-300 dark:border-amber-800 bg-amber-50/70 dark:bg-amber-950/20 px-2.5 py-1.5 text-[12px]" data-testid="dated-duplicates">
                <span className="flex-1 min-w-0">
                  {pairs.length === 1
                    ? `${pairs[0]!.a.title} and ${pairs[0]!.b.title} look like one thing.`
                    : `${countOf(pairs.length, "pair")} here look like one thing each.`}
                </span>
                <button type="button" onClick={() => setMerging(true)} className="shrink-0 font-medium text-accent hover:underline">
                  Put together
                </button>
              </div>
            )}
            {group(card.overdue, late, true)}
            {(card.overdue || card.upcoming) && (
              <div className="flex items-center gap-2 px-3 pt-2">
                <span className="h-px flex-1 bg-amber-300/70 dark:bg-amber-700/60" />
                <span className="text-[10px] uppercase tracking-widest text-amber-700 dark:text-amber-400">Today</span>
                <span className="h-px flex-1 bg-amber-300/70 dark:bg-amber-700/60" />
              </div>
            )}
            {card.today && <ul className="divide-y divide-line/40 dark:divide-slate-800/40">{(card.today.entries ?? []).filter((e) => !gone.has(e.id)).map((e) => row(e, false))}</ul>}
            {group(card.upcoming, "Coming up", false)}
            {/* One control on the card's line, the chevron; its page is here (#9174). */}
            <Link to={collection.route} className="flex items-center gap-1 pl-9 pr-3 pt-1 text-xs text-accent hover:underline">
              Open {collection.label} <ArrowRight size={12} aria-hidden />
            </Link>
          </div>
        )}
        {merging && (
          <Suspense fallback={null}>
            <DuplicateRecordsSheet slug={slug} onClose={() => setMerging(false)} />
          </Suspense>
        )}
      </div>
    </li>
  );
}
