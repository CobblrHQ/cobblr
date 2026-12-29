// What a printer's own tables know that its history log does not (#10067):
// the prints it was seen making and every change to its bed. Read for the
// "what happened here" story; four bounded statements and one more for the links.

import { platform } from "@cobblr/platform-contract";
import type { StoryItem, StoryQuery } from "@cobblr/platform-contract/story";
import type { Kysely } from "kysely";
import type { DigifabDB } from "./db.js";

const BED_WORDS: Record<string, string> = { printing: "The bed is in use.", needs_clearing: "The bed is waiting to be cleared.", clear: "The bed is clear." };

export function printLines(p: { file_ref: string | null; status: string; started_at: Date | null; ended_at: Date | null }, from: Date, to: Date): StoryItem[] {
  const file = p.file_ref ? ` of ${p.file_ref.split("/").pop()}` : "";
  const out: StoryItem[] = [];
  const inside = (d: Date | null): d is Date => !!d && d >= from && d <= to;
  if (inside(p.started_at)) out.push({ at: p.started_at.toISOString(), said: `A print${file} was seen starting.` });
  if (inside(p.ended_at)) out.push({ at: p.ended_at.toISOString(), said: `The print${file} ${p.status === "failed" ? "failed" : "finished"}.` });
  return out;
}

export function bedLine(r: { at: Date; event: string; applied: boolean; from_state: string | null; to_state: string | null; detail: unknown }): StoryItem | null {
  const detail = r.detail as { why?: unknown; chain_id?: unknown; because?: { rule?: string; times?: number; lastAt?: string } } | null;
  const why = detail?.because?.rule ?? detail?.why;
  const said = r.event === "start_refused" ? "A print was not started."
    : r.event === "camera_unsure" ? "The camera could not tell whether the bed is clear, so it was left as it was."
    : r.applied && r.to_state && r.from_state !== r.to_state ? BED_WORDS[r.to_state] ?? null
    : !r.applied && typeof why === "string" ? "The bed was left as it was." : null;
  if (!said) return null;
  const by = r.event === "mark_clear" ? "A person marked it clear." : r.event === "camera_clear" ? "The camera saw that it is clear." : null;
  return { at: detail?.because?.lastAt ?? new Date(r.at).toISOString(), said, why: by ?? (typeof why === "string" ? why : null), ...(typeof detail?.chain_id === "string" ? { chainId: detail.chain_id } : {}), ...(detail?.because?.times ? { times: detail.because.times } : {}) };
}

export async function printerStory(db: Kysely<DigifabDB>, q: Pick<StoryQuery, "ref" | "from" | "to" | "limit">): Promise<StoryItem[]> {
  const links = await db.selectFrom("digifab_device_links").select(["connection_id", "remote_device_id"]).where("machine_id", "=", q.ref.entityId).execute();
  if (!links.length) return [];
  const [prints, bed, pending, claims] = await Promise.all([
    db.selectFrom("digifab_observed_prints").select(["file_ref", "status", "started_at", "ended_at"])
      .where((eb) => eb.or(links.map((l) => eb.and([eb("connection_id", "=", l.connection_id), eb("serial", "=", l.remote_device_id)]))))
      .where((eb) => eb.or([eb.and([eb("started_at", ">=", q.from), eb("started_at", "<=", q.to)]), eb.and([eb("ended_at", ">=", q.from), eb("ended_at", "<=", q.to)])]))
      .orderBy("created_at", "desc").limit(q.limit).execute(),
    db.selectFrom("digifab_bed_history").select(["at", "event", "applied", "from_state", "to_state", "detail"])
      .where((eb) => eb.or(links.map((l) => eb.and([eb("connection_id", "=", l.connection_id), eb("remote_device_id", "=", l.remote_device_id)]))))
      .where("at", ">=", q.from).where("at", "<=", q.to)
      .orderBy("at", "desc").limit(q.limit).execute(),
    db.selectFrom("digifab_tray_readings").select(["slot", "pending_since", "pending_chain_id"])
      .where((eb) => eb.or(links.map((l) => eb.and([eb("connection_id", "=", l.connection_id), eb("serial", "=", l.remote_device_id)]))))
      .where("pending_since", "is not", null).where("pending_since", ">=", q.from).where("pending_since", "<=", q.to)
      .orderBy("pending_since", "desc").limit(q.limit).execute(),
    db.selectFrom("digifab_slot_questions").select(["slot", "asking_at", "chain_id"])
      .where("machine_id", "=", q.ref.entityId).where("closed_at", "is", null).where("asked_at", "is", null).where("asking_at", "is not", null).where("asking_at", ">=", q.from).where("asking_at", "<=", q.to)
      .orderBy("asking_at", "desc").limit(q.limit).execute(),
  ]);
  return [...prints.flatMap((p) => printLines(p, q.from, q.to)), ...bed.map(bedLine).filter((x): x is StoryItem => !!x),
    ...pending.map((r): StoryItem => ({
      at: new Date(r.pending_since!).toISOString(), said: `Slot ${r.slot}'s changed reading is waiting to stand still.`,
      why: "A transient reading must not move stock or ask a question. The saved settling rule waits before following it.",
      chainId: r.pending_chain_id ?? undefined,
    })), ...claims.map((r): StoryItem => ({
      at: new Date(r.asking_at!).toISOString(), said: `Slot ${r.slot}’s card is waiting for its message attempt to finish.`,
      why: "The question stays unasked until the message result is known. After ten minutes an interrupted claim can retry with the same message key.", chainId: r.chain_id ?? undefined,
    }))];
}

export function registerPrinterStory(): void {
  platform().activity.registerStorySource({
    id: "digifab.printers",
    kinds: ["machines:machine"],
    read: async (q) => printerStory((await platform().tenants.getDb(q.orgId)) as Kysely<DigifabDB>, q),
  });
}
