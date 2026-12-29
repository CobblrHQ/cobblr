// The pass that keeps a connected Spoolman current without anyone pressing
// Sync (inventory.spoolman-read): every minute, the workspaces with a
// connection whose automatic reading is on. The reading itself is
// syncSpoolman, the same one Sync runs.
import { platform } from "@cobblr/platform-contract";
import { narrowSweep } from "@cobblr/platform-contract/sweep-candidates";
import type { Kysely } from "kysely";
import type { InventoryDB } from "../db.js";
import { autoReadOn, readingOf } from "./spoolman-state.js";
import { settleRuns } from "./spoolman-weight.js";
import { SPOOLMAN_TYPE, syncSpoolman } from "./spoolman.js";

export const SPOOLMAN_READ_PASS = "inventory.spoolman-read";
export const SPOOLMAN_READ_EVERY_MS = 60_000;
/** A round lands a little early or late; a retry due within this is due. */
const SLACK_MS = 10_000;

async function connectionsToRead(orgId: string) {
  return (await platform().devices.connections().list(orgId))
    .filter((c) => c.type === SPOOLMAN_TYPE && c.enabled && autoReadOn(c));
}

export async function hasSpoolmanToRead({ orgId }: { orgId: string }): Promise<boolean> {
  return (await connectionsToRead(orgId)).length > 0;
}

export async function readWorkspaceSpoolmans(orgId: string, db: Kysely<InventoryDB>, now: Date): Promise<{ read: number }> {
  let read = 0;
  for (const conn of await connectionsToRead(orgId)) {
    const next = readingOf(conn).next_try_at;
    if (next && Date.parse(next) > now.getTime() + SLACK_MS) continue;
    try {
      const out = await syncSpoolman(db, orgId, conn.id, { automatic: true, now });
      if (out.status === 200) read++;
    } catch (err) {
      platform().health.notePassFailure(SPOOLMAN_READ_PASS, orgId, err);
      console.error("[inventory] Spoolman read failed:", (err as Error).message);
    }
  }
  await settleRuns(db, orgId, now);
  return { read };
}

export function registerSpoolmanReading(): void {
  const pass = narrowSweep({
    name: SPOOLMAN_READ_PASS,
    module: "inventory",
    everyMs: SPOOLMAN_READ_EVERY_MS,
    visit: ({ orgId, db, now }) => readWorkspaceSpoolmans(orgId, db as Kysely<InventoryDB>, now),
  }, hasSpoolmanToRead);
  const candidates = pass.candidates!;
  // SAYS-WHY: syncSpoolman explains actual spool repairs and stockWrite records weight changes; unchanged readings only refresh internal retry state.
  platform().sweeps.register({
    ...pass,
    candidates: async (orgIds, ctx) => {
      if (!orgIds.length) return [];
      const enabled = new Set(await platform().devices.connections().enabledWorkspaces(orgIds));
      return candidates(orgIds.filter((id) => enabled.has(id)), ctx);
    },
  });
}
