import { platform } from "@cobblr/platform-contract";
import { kindOf, type ScheduleRow } from "./schedules-store.js";

export interface ScheduleProblem {
  why: string;
  record_gone: boolean;
  entity_title: string | null;
}

const recordKey = (s: ScheduleRow) => `${kindOf(s)}|${s.entity_id}`;

/** The schedules that can no longer do what they say: their record is gone, or
 *  it stopped keeping the counter they follow, so the service would never come
 *  due and nothing would say so. The page is asked in one read, and only a
 *  record that read could not find is asked about again. A read that fails is
 *  no answer: its schedules are not called broken. */
export async function schedulesNeedingAttention(orgId: string, rows: readonly ScheduleRow[]): Promise<Map<string, ScheduleProblem>> {
  const out = new Map<string, ScheduleProblem>();
  const live = rows.filter((s) => !s.ended_at);
  if (!live.length) return out;
  const records = new Map(live.map((s) => [recordKey(s), { kind: kindOf(s), id: s.entity_id }] as const));

  const titles = new Map<string, string | null>();
  const gone = new Set<string>();
  try {
    for (const r of await platform().entities.lookupMany(orgId, [...records.values()])) titles.set(`${r.kind}|${r.id}`, r.title ?? null);
    await platform().db.fanOut(orgId, [...records].filter(([key]) => !titles.has(key)), async ([key, r]) => {
      if (await platform().entities.recordIsGone(orgId, r.kind, r.id)) gone.add(key);
    });
  } catch (err) {
    console.warn("[core-maintenance] the records of the schedules could not be checked:", (err as Error).message);
  }

  const counters = new Map<string, Set<string> | null>();
  for (const kind of new Set(live.filter((s) => s.counter_field).map(kindOf))) {
    try {
      counters.set(kind, new Set((await platform().entities.countersFor(orgId, kind)).map((c) => c.key)));
    } catch (err) {
      console.warn(`[core-maintenance] the counters of ${kind} could not be read:`, (err as Error).message);
      counters.set(kind, null);
    }
  }

  for (const s of live) {
    const entity_title = titles.get(recordKey(s)) ?? null;
    if (gone.has(recordKey(s))) {
      out.set(s.id, { why: "The record this schedule is for is no longer here.", record_gone: true, entity_title });
      continue;
    }
    const kept = s.counter_field ? counters.get(kindOf(s)) : null;
    if (s.counter_field && kept && !kept.has(s.counter_field)) {
      out.set(s.id, { why: `Its record no longer keeps a counter called "${s.counter_field}", so this can't come due by use.`, record_gone: false, entity_title });
    }
  }
  return out;
}
