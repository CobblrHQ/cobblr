// What Cobblr can fill in on records already filed: one line above a list, or
// on a record, that opens every value with the field it goes in and the site it
// came from. Nothing changes until "Fill them"; "Not now" is remembered for
// those values.

import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { detailsOf, detailWords, FILL_MISSING_DETAILS, LEAVE_MISSING_DETAILS, missingDetailsWords, stillLookingWords, type PickedDetail, type RecordMissingDetails } from "@cobblr/platform-contract/missing-details";
import { countOf } from "@cobblr/platform-contract/plural";
import { webFactStamp } from "@cobblr/platform-contract/web-fact";
import { productName } from "./product-name";
import { useOptionalPlatformWeb } from "./context";
import { Modal } from "./Modal";
import { errorSentence } from "./MutationError";
import { useRunAction } from "./run-action";
import { useToast } from "./ToastContext";
import { WebFactSourceWords } from "./WebFactLine";

const keyOf = (recordId: string, field: string) => `${recordId} ${field}`;

function OfferLine({ words, onOpen, testId }: { words: string; onOpen: () => void; testId: string }) {
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-2 rounded-lg border border-line dark:border-slate-700 bg-subtle/60 dark:bg-slate-800/50 px-3 py-2 text-sm" data-testid={testId}>
      <span className="min-w-0 flex-1 basis-52 text-content dark:text-mortar-100">{words}</span>
      <button type="button" onClick={onOpen} className="min-h-11 rounded-md bg-accent px-3 text-xs font-medium text-white hover:opacity-90 sm:min-h-8">
        See them
      </button>
    </div>
  );
}

/** Above a list's rows. Draws nothing while there is nothing to fill in. */
export function MissingDetailsBar({ kind }: { kind: string }) {
  const host = useOptionalPlatformWeb();
  const ask = host?.api.missingDetails;
  const [open, setOpen] = useState(false);
  const q = useQuery({
    queryKey: ["missing-details", host?.orgSlug, kind],
    queryFn: () => ask!(host!.orgSlug, kind),
    enabled: !!ask,
    staleTime: 60_000,
    retry: false,
    // More answers arrive a few a minute while old records are looked up.
    refetchInterval: (query) => ((query.state.data?.offer?.looking_up ?? 0) > 0 ? 60_000 : false),
  });
  const offer = q.data?.offer;
  if (!offer) return null;
  return (
    <>
      <OfferLine testId="missing-details-bar" words={`${productName()} can fill ${missingDetailsWords(offer.details, offer.records, offer.noun)}.`} onOpen={() => setOpen(true)} />
      {open && <ListReview kind={kind} noun={offer.noun} lookingUp={offer.looking_up} onClose={() => setOpen(false)} />}
    </>
  );
}

function ListReview({ kind, noun, lookingUp, onClose }: { kind: string; noun: string; lookingUp: number; onClose: () => void }) {
  const host = useOptionalPlatformWeb()!;
  const q = useQuery({
    queryKey: ["missing-details-review", host.orgSlug, kind],
    queryFn: () => host.api.reviewMissingDetails!(host.orgSlug, kind),
    enabled: !!host.api.reviewMissingDetails,
    retry: false,
    // What a person is ticking does not move under them.
    refetchOnWindowFocus: false,
  });
  if (q.isError) {
    return (
      <Modal open onClose={onClose} title="Missing details" size="lg">
        <p role="alert" className="text-sm text-ember-600 dark:text-ember-400">
          {errorSentence(q.error, "Couldn't load what can be filled in.")}
        </p>
      </Modal>
    );
  }
  if (!q.data) {
    return (
      <Modal open onClose={onClose} title="Missing details" size="lg">
        <p className="text-sm text-muted dark:text-slate-400">Loading…</p>
      </Modal>
    );
  }
  return <MissingDetailsReviewDialog records={q.data.records} more={q.data.more} noun={noun} lookingUp={lookingUp} onClose={onClose} />;
}

/** On a record's own fields. */
export function RecordMissingDetailsOffer({ offer }: { offer: RecordMissingDetails }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <OfferLine testId="record-missing-details" words={`${productName()} can fill ${countOf(offer.details.length, "missing detail")} here.`} onOpen={() => setOpen(true)} />
      {open && <MissingDetailsReviewDialog records={[offer]} more={0} noun="record" lookingUp={0} onClose={() => setOpen(false)} />}
    </>
  );
}

/** Every value offered, a row per record, all ticked to begin with. */
export function MissingDetailsReviewDialog({ records, more, noun, lookingUp, onClose }: { records: readonly RecordMissingDetails[]; more: number; noun: string; lookingUp: number; onClose: () => void }) {
  // PRESS-ARGS: the values on screen, each with its record and field, go with the press.
  const runAction = useRunAction();
  const toast = useToast();
  const [off, setOff] = useState<ReadonlySet<string>>(() => new Set());
  const [busy, setBusy] = useState(false);
  const all = useMemo<PickedDetail[]>(() => records.flatMap((r) => r.details.map((d) => ({ record_id: r.id, field: d.field, value: d.value }))), [records]);
  const ticked = all.filter((p) => !off.has(keyOf(p.record_id, p.field)));
  const tick = (key: string, on: boolean) =>
    setOff((was) => {
      const next = new Set(was);
      if (on) next.delete(key);
      else next.add(key);
      return next;
    });
  const press = async (actionId: string, details: readonly PickedDetail[]) => {
    setBusy(true);
    try {
      // PRESS-ARGS: the values on screen, each with its record and field.
      const run = await runAction({ actionId, args: { details } });
      const said = run.result as { ok?: boolean; skipped?: boolean; error?: string; summary?: string } | null;
      if (said?.ok === false) toast.error(said.error ?? "Couldn't do that.");
      else {
        if (said?.skipped && said.summary) toast.info(said.summary);
        onClose();
      }
    } catch (e) {
      toast.error(errorSentence(e, "Couldn't do that."));
    } finally {
      setBusy(false);
    }
  };
  const still = stillLookingWords(lookingUp, noun);
  return (
    <Modal
      open
      onClose={onClose}
      title={records.length === 1 ? `Missing details: ${records[0]!.title}` : "Missing details"}
      size="lg"
      footer={
        <div className="flex gap-2">
          <button type="button" disabled={busy || !all.length} onClick={() => void press(LEAVE_MISSING_DETAILS, all)} className="min-h-11 flex-1 rounded-md border border-line dark:border-slate-700 text-sm disabled:opacity-50">
            Not now
          </button>
          <button type="button" disabled={busy || !ticked.length} onClick={() => void press(FILL_MISSING_DETAILS, ticked)} className="min-h-11 flex-1 rounded-md bg-accent text-sm font-medium text-white disabled:opacity-50">
            Fill them
          </button>
        </div>
      }
    >
      <div className="space-y-4" data-testid="missing-details-review">
        <p className="text-sm text-muted dark:text-slate-400">
          {all.length ? `${ticked.length} of ${missingDetailsWords(detailsOf(records), records.length, noun)} ticked. Only empty fields are filled, and Undo empties them again.` : "There is nothing to fill in right now."}
        </p>
        {records.map((r) => (
          <section key={r.id} className="space-y-1" aria-label={r.title}>
            {records.length > 1 && <h3 className="text-sm font-semibold text-content dark:text-mortar-100 break-words">{r.title}</h3>}
            <ul className="divide-y divide-line dark:divide-slate-700">
              {r.details.map((d) => {
                const key = keyOf(r.id, d.field);
                return (
                  <li key={key} className="py-1">
                    <label className="flex min-h-11 cursor-pointer items-center gap-3 text-sm sm:min-h-8">
                      <input type="checkbox" className="accent-cobble-600" checked={!off.has(key)} disabled={busy} onChange={(e) => tick(key, e.target.checked)} />
                      <span className="min-w-0 break-words text-content dark:text-mortar-100">
                        {d.label}: <strong>{detailWords(d)}</strong>
                      </span>
                    </label>
                    <p className="pl-7 text-[11px] leading-snug text-muted dark:text-slate-400">
                      <WebFactSourceWords stamp={webFactStamp(d.web)} unit={d.unit} />
                    </p>
                  </li>
                );
              })}
            </ul>
          </section>
        ))}
        {more > 0 && <p className="text-xs text-muted dark:text-slate-400">Another {countOf(more, noun)} can be filled in after these.</p>}
        {still && <p className="text-xs text-muted dark:text-slate-400">{still}</p>}
      </div>
    </Modal>
  );
}
