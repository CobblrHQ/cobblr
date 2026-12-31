// The periodic side of filling in old records: each workspace's own check of
// its own lists (missing-details.ts), and the look-ups its unanswered records
// wait for, a few at a time and after the day's scans.
//
// BORN WITH: nothing (a new workspace has no filed record to check; the first
// one it files is known of when its product is looked up, or its page opened).

import type { Kysely } from "kysely";
import { platform } from "@cobblr/platform-contract";
import { ENTITY_SAVED_EVENT, type EntitySavedEvent } from "@cobblr/platform-contract/entity-saved";
import type { TenantSweepPass } from "@cobblr/platform-contract/sweeps";
import type { CoreScanDB } from "../db.js";
import { checkWorkspace, offerWhatIsAnswered, recheckSaved } from "./missing-details.js";
import { researchOn, startResearch, type ResearchDeps, type ResearchEnd } from "./research-pass.js";

type Db = Kysely<CoreScanDB>;

export const MISSING_DETAILS_PASS = "core-scan.missing-details";
const HOUR_MS = 3_600_000;
/** How often a workspace's lists are walked. */
const EVERY_MS = 6 * HOUR_MS;
/** While records wait to be looked up, how often a few more are asked for. */
const DRAIN_MS = 60_000;
const PER_ROUND = 3;
/** A search engine that refused is left alone this long. */
const REFUSED_MS = HOUR_MS;

/** Walked again this long after the last walk. A little under the cadence: a
 *  round a moment early still walks. */
const WALK_AFTER_MS = EVERY_MS * 0.9;
/** A save heard by another api process, or a field added to a list, wakes no
 *  resting workspace here: it is looked at once a day all the same. */
const REST_MS = 24 * HOUR_MS;

/** Workspaces with nothing a product could fill in, and until when: no visit
 *  before then unless a record is saved there. */
const resting = new Map<string, number>();
/** Workspaces with more look-ups due than one round starts. The next round
 *  comes a minute later for these and opens no other workspace. */
const draining = new Set<string>();
/** When this process last walked each workspace's lists; a round that only
 *  looks up a few more records does not walk them again. */
const walkedAt = new Map<string, number>();
/** Workspaces whose day's share is spent, until the next day (UTC). */
const spentUntil = new Map<string, number>();
let refusedUntil = 0;

const nextDay = (now: number): number => Date.parse(`${new Date(now).toISOString().slice(0, 10)}T00:00:00Z`) + 24 * HOUR_MS;

/** How a look-up ended, kept where the next round reads it. */
async function noteEnd(orgId: string, entityId: string, how: ResearchEnd, now: number): Promise<void> {
  if (how === "limit") {
    spentUntil.set(orgId, nextDay(now));
    return;
  }
  const db = (await platform().tenants.getDb(orgId)) as unknown as Db;
  if (how === "refused" || how === "failed") {
    // A look-up that broke says nothing about the engine: only it waits.
    if (how === "refused") refusedUntil = now + REFUSED_MS;
    await db.updateTable("core_scan_missing_lookups").set({ due_at: new Date(now + REFUSED_MS) }).where("entity_id", "=", entityId).execute();
  } else {
    await db.deleteFrom("core_scan_missing_lookups").where("entity_id", "=", entityId).execute();
  }
}

/** Start the next few look-ups. True while more are due and may be asked. */
async function lookUpSome(orgId: string, db: Db, now: number, deps?: ResearchDeps): Promise<boolean> {
  if ((!deps && !researchOn()) || now < refusedUntil || now < (spentUntil.get(orgId) ?? 0)) return false;
  const due = await db
    .selectFrom("core_scan_missing_lookups")
    .select(["entity_id", "item_id"])
    .where("due_at", "<=", new Date(now))
    .orderBy("due_at")
    .orderBy("entity_id")
    .limit(PER_ROUND + 1)
    .execute();
  for (const next of due.slice(0, PER_ROUND)) {
    startResearch(
      {
        orgId,
        itemId: next.item_id,
        userId: null,
        offer: true,
        ended: async (how) => {
          await noteEnd(orgId, next.entity_id, how, deps?.now?.() ?? Date.now());
          await platform().tenants.releaseIdleDb(orgId);
        },
      },
      deps,
    );
  }
  return due.length > PER_ROUND;
}

export function missingDetailsPass(deps?: ResearchDeps): TenantSweepPass {
  return {
    name: MISSING_DETAILS_PASS,
    everyMs: EVERY_MS,
    drainMs: DRAIN_MS,
    module: "core-scan",
    candidates: async (orgIds, { named }) => {
      if (named) {
        for (const id of orgIds) walkedAt.delete(id);
        return orgIds;
      }
      const at = Date.now();
      return orgIds.filter((id) => draining.has(id) || (at >= (resting.get(id) ?? 0) && at - (walkedAt.get(id) ?? 0) >= WALK_AFTER_MS));
    },
    visit: async ({ orgId, db, now }) => {
      const at = now.getTime();
      if (at - (walkedAt.get(orgId) ?? 0) >= WALK_AFTER_MS) {
        const found = await checkWorkspace(orgId, at);
        walkedAt.set(orgId, at);
        if (found.open === 0) {
          resting.set(orgId, at + REST_MS);
          draining.delete(orgId);
          return { offered: 0, backlog: false };
        }
        resting.delete(orgId);
      }
      const backlog = await lookUpSome(orgId, db as Db, at, deps);
      if (backlog) draining.add(orgId);
      else draining.delete(orgId);
      return { backlog };
    },
  };
}

/** Registered once at boot. */
export function registerMissingDetails(): void {
  offerWhatIsAnswered();
  // SAYS-WHY: the pass writes no record. It keeps what may be offered; a person's "Fill them" writes the record, with its own History line.
  platform().sweeps.register(missingDetailsPass());
  // SAYS-WHY: a save changes only what is still offered on that record, never the record.
  platform().events.on(ENTITY_SAVED_EVENT, "core-scan", async (payload: unknown) => {
    const e = payload as EntitySavedEvent;
    if (e.kind.startsWith("core-scan:")) return;
    // Its lists are walked at the next round, not a cadence after the last.
    if (resting.delete(e.orgId)) walkedAt.delete(e.orgId);
    if (!e.created) await recheckSaved(e.orgId, e.id);
  });
}
