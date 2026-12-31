// What can be filled in on records already filed, as actions: read it, fill it,
// say "Not now", and take either back (services/missing-details.ts). The page's
// buttons, the API and the assistant all come through here. Wired in ./index.ts.

import { z } from "zod";
import { ActionRefusal, platform, readListArg, type ActionInvokeContext } from "@cobblr/platform-contract";
import { countOf } from "@cobblr/platform-contract/plural";
import { detailsOf, detailWords, missingDetailsWords, pickedOf, stillLookingWords, type MissingDetailsReview, type PickedDetail, type RecordMissingDetails } from "@cobblr/platform-contract/missing-details";
import { fillOffers, leaveOffers, MAX_RECORDS, nounOf, offerAgain, offeredLists, reviewOffers, unfillOffers, type FilledRecord, type Person } from "../services/missing-details.js";

const Picked = z.array(z.object({ record_id: z.string().min(1).max(100), field: z.string().min(1).max(200), value: z.union([z.string(), z.number()]) }));
const Stamp = z.object({ by: z.enum(["evidence", "inference", "person"]) }).catchall(z.unknown());
const Filled = z.array(
  z.object({
    kind: z.string(),
    id: z.string(),
    title: z.string(),
    fields: z.array(z.object({ name: z.string(), value: z.union([z.string(), z.number()]), prior: Stamp.nullable(), code: z.string().nullable() })),
  }),
);
const Left = z.array(z.object({ kind: z.string(), id: z.string(), fields: z.array(z.object({ name: z.string(), value: z.union([z.string(), z.number()]) })) }));

const TOO_MANY = `Name at most ${MAX_RECORDS} records at a time.`;

type Args = Record<string, unknown>;
const argsOf = (ctx: ActionInvokeContext): Args => (ctx.args ?? {}) as Args;
const given = (v: unknown): unknown => {
  if (typeof v !== "string") return v;
  try {
    return JSON.parse(v) as unknown;
  } catch {
    return v;
  }
};

async function person(ctx: ActionInvokeContext): Promise<Person> {
  if (!ctx.userId) throw new ActionRefusal("Only a person can say what to fill in.");
  const { role } = await platform().auth.entityReader(ctx.orgId, ctx.userId);
  return { orgId: ctx.orgId, userId: ctx.userId, role };
}

function which(ctx: ActionInvokeContext): { of: { kind?: string; recordIds?: string[] }; picks: PickedDetail[] | null } {
  const args = argsOf(ctx);
  const ids = readListArg(args, "record_ids");
  if (ids.length > MAX_RECORDS) throw new ActionRefusal(TOO_MANY);
  const kind = typeof args.kind === "string" && args.kind.trim() ? args.kind.trim() : undefined;
  const of = { ...(kind ? { kind } : {}), ...(ids.length ? { recordIds: ids } : {}) };
  if (args.details === undefined || args.details === null || args.details === "") return { of, picks: null };
  const picks = Picked.safeParse(given(args.details));
  if (!picks.success) throw new ActionRefusal("details is a list of { record_id, field, value }, as core-scan:missing-details gives them.");
  if (new Set(picks.data.map((p) => p.record_id)).size > MAX_RECORDS) throw new ActionRefusal(TOO_MANY);
  return { of, picks: picks.data };
}

/** What the records of a run are called: the list's own word when they are all
 *  of one list. */
async function nounFor(orgId: string, records: ReadonlyArray<{ kind: string }>): Promise<string> {
  const kinds = [...new Set(records.map((r) => r.kind))];
  return kinds.length === 1 ? nounOf(orgId, kinds[0]!) : "record";
}

const NOTHING = "There is nothing to fill in right now.";
const rest = (more: number, noun: string) => (more > 0 ? ` Another ${countOf(more, noun)} can be filled in: run it again for those.` : "");

/** The records a run would touch, narrowed to the values picked. */
function narrowed(review: MissingDetailsReview, picks: readonly PickedDetail[] | null): RecordMissingDetails[] {
  if (!picks) return review.records;
  const picked = pickedOf(picks);
  return review.records
    .map((r) => ({ ...r, details: r.details.filter((d) => picked(r.id, d.field) !== undefined) }))
    .filter((r) => r.details.length > 0);
}

const LINES = 12;

async function plan(ctx: ActionInvokeContext, title: (words: string) => string) {
  const who = await person(ctx);
  const { of, picks } = which(ctx);
  const review = await reviewOffers(who, picks ? { ...of, recordIds: [...new Set(picks.map((p) => p.record_id))] } : of);
  const records = narrowed(review, picks);
  if (!records.length) return { error: NOTHING };
  const noun = await nounFor(ctx.orgId, records);
  const lines = records.slice(0, LINES).map((r) => `${r.title}: ${r.details.map((d) => `${d.label} ${detailWords(d)} (${d.web.host})`).join(", ")}`);
  if (records.length > LINES) lines.push(`And ${countOf(records.length - LINES, noun)} more.`);
  return { title: title(missingDetailsWords(detailsOf(records), records.length, noun)), lines, affected: records.map((r) => ({ kind: r.kind, id: r.id })) };
}

export function registerMissingDetailsActions(): void {
  const actions = platform().actions;

  actions.registerHandler("core-scan.missing-details", async (ctx) => {
    const who = await person(ctx);
    const { of } = which(ctx);
    const review = await reviewOffers(who, of);
    if (!review.records.length) return { ok: true, summary: NOTHING, records: [] };
    const noun = await nounFor(ctx.orgId, review.records);
    const lists = of.recordIds ? [] : await offeredLists(who, of.kind);
    const lookingUp = lists.reduce((n, l) => n + l.looking_up, 0);
    const words = missingDetailsWords(detailsOf(review.records), review.records.length, noun);
    const still = stillLookingWords(lookingUp, noun);
    return {
      ok: true,
      summary: `${words[0]!.toUpperCase()}${words.slice(1)} can be filled in.${review.more ? ` Another ${countOf(review.more, noun)} ${review.more === 1 ? "is" : "are"} not listed here.` : ""}${still ? ` ${still}` : ""}`,
      records: review.records,
      more: review.more,
      looking_up: lookingUp,
    };
  });

  actions.registerPlanner("core-scan.fill-missing-details", (ctx) => plan(ctx, (words) => `Fill ${words}`));
  actions.registerHandler("core-scan.fill-missing-details", async (ctx) => {
    const who = await person(ctx);
    const { of, picks } = which(ctx);
    const run = await fillOffers(who, of, picks);
    const details = run.filled.reduce((n, r) => n + r.fields.length, 0);
    if (!details) return { ok: true, skipped: true, summary: picks?.length ? "Nothing was filled: those fields have changed since." : NOTHING, filled: [] };
    const noun = await nounFor(ctx.orgId, run.filled);
    const missed = run.asked - details;
    return {
      ok: true,
      summary: `Filled ${missingDetailsWords(details, run.filled.length, noun)}.${missed > 0 ? ` ${countOf(missed, "detail")} had changed since and ${missed === 1 ? "was" : "were"} left alone.` : ""}${picks ? "" : rest(run.more, noun)}`,
      filled: run.filled,
      more: run.more,
    };
  });
  // UNDO: a value somebody changed or stamped as theirs since is kept (emptyRecord); only one that still carries the site's stamp is emptied.
  actions.registerUndo("core-scan.fill-missing-details", (result) => {
    const filled = (result as { filled?: unknown[] } | null)?.filled;
    return Array.isArray(filled) && filled.length ? { action_id: "core-scan:restore-missing-details", args: { filled } } : null;
  });

  actions.registerPlanner("core-scan.leave-missing-details", (ctx) => plan(ctx, (words) => `Leave ${words} empty`));
  actions.registerHandler("core-scan.leave-missing-details", async (ctx) => {
    const who = await person(ctx);
    const { of, picks } = which(ctx);
    const run = await leaveOffers(who, of, picks);
    const details = run.left.reduce((n, r) => n + r.fields.length, 0);
    if (!details) return { ok: true, skipped: true, summary: NOTHING, left: [] };
    const noun = await nounFor(ctx.orgId, run.left);
    return { ok: true, summary: `Left ${missingDetailsWords(details, run.left.length, noun)} empty.${picks ? "" : rest(run.more, noun)}`, left: run.left, more: run.more };
  });
  // UNDO: it takes back only the "leave it empty" mark; no record is written, so nothing a teammate did can be lost.
  actions.registerUndo("core-scan.leave-missing-details", (result) => {
    const left = (result as { left?: unknown[] } | null)?.left;
    return Array.isArray(left) && left.length ? { action_id: "core-scan:restore-missing-details", args: { left } } : null;
  });

  actions.registerHandler("core-scan.restore-missing-details", async (ctx) => {
    const who = await person(ctx);
    const args = argsOf(ctx);
    if (args.left !== undefined) {
      const left = Left.safeParse(given(args.left));
      if (!left.success) return { ok: false, error: "There is nothing here to put back." };
      const again = await offerAgain(who, left.data);
      return { ok: true, summary: `${countOf(again, "detail")} can be filled in again.` };
    }
    const filled = Filled.safeParse(given(args.filled));
    if (!filled.success) return { ok: false, error: "There is nothing here to put back." };
    const { emptied, kept } = await unfillOffers(who, filled.data as unknown as FilledRecord[]);
    const changed = kept > 0 ? ` ${countOf(kept, "detail")} changed since and ${kept === 1 ? "was" : "were"} kept.` : "";
    return { ok: true, summary: `${countOf(emptied, "detail")} ${emptied === 1 ? "is" : "are"} empty again.${changed}` };
  });
}
