// One sweep makes every scheduled backup happen. A destination is due when its
// next_run_at has passed; the sweep claims it by moving next_run_at forward in
// the same statement (so two api containers never both take it), runs it, and
// runDestination sets the next time: a cadence after a success, a short delay
// after a failure. There is no queued tick to seed or lose, so turning a
// schedule on, a restart, and a deploy cannot change when a backup runs.
import { sql } from "kysely";
import { platform } from "@cobblr/platform-contract";
import { ORG_ROLES, roleSatisfies } from "@cobblr/platform-contract/org-roles";
import { meta } from "../db/meta.js";
import { runExclusive } from "./exclusive.js";
import { isLate } from "./backup-schedule.js";
import { runDestination } from "./backup-destinations.js";

/** How long a claimed destination is left alone: a run that dies mid-way is
 *  retried after this, not never. */
export const CLAIM_LEASE_MS = 60 * 60_000;
const SWEEP_EVERY_MS = 5 * 60_000;
const MAX_PER_SWEEP = 20;

/** The destinations due now, claimed. */
export async function claimDueDestinations(now: Date): Promise<string[]> {
  const lease = new Date(now.getTime() + CLAIM_LEASE_MS);
  const { rows } = await sql<{ id: string }>`
    update backup_destinations set next_run_at = ${lease}
    where id in (
      select id from backup_destinations
      where enabled and schedule <> 'off' and (next_run_at is null or next_run_at <= ${now})
        and not exists (select 1 from orgs o where o.id = backup_destinations.org_id and o.dropping_at is not null)
      order by next_run_at nulls first
      limit ${MAX_PER_SWEEP}
      for update skip locked
    )
    returning id`.execute(meta);
  return rows.map((r) => r.id);
}

export async function notifyOwnersOfBackup(orgId: string, eventType: string, message: string): Promise<void> {
  const owners = await meta
    .selectFrom("org_memberships")
    .select("user_id")
    .where("org_id", "=", orgId)
    .where("role", "in", ORG_ROLES.filter((r) => roleSatisfies(r, ["admin"])))
    .execute();
  for (const o of owners) {
    // PAGE-LINK: the Backups page lists every destination and why each one is late or failing
    // dispatch-per-row-ok: one notice per owner, each with its own channels
    await platform().notifications.dispatch({ orgId, userId: o.user_id, eventType, message, link_url: "/configuration/backup", priority: "high" });
  }
}

/** Destinations that have not succeeded for two intervals, told once each. */
export async function tellOwnersOfLateBackups(now: Date): Promise<number> {
  const rows = await meta
    .selectFrom("backup_destinations")
    .select(["id", "org_id", "label", "schedule", "enabled", "last_success_at", "created_at"])
    .where("enabled", "=", true)
    .where("schedule", "<>", "off")
    .where("late_notified_at", "is", null)
    .execute();
  let told = 0;
  for (const d of rows) {
    if (!isLate(d, now)) continue;
    await meta.updateTable("backup_destinations").set({ late_notified_at: now }).where("id", "=", d.id).execute();
    await notifyOwnersOfBackup(d.org_id, "platform.backup.late", `No backup to ${d.label} has succeeded for a while, so your newest backup is old. Open Backups to see why.`).catch(() => {});
    told++;
  }
  return told;
}

export async function sweepBackups(now: Date = new Date()): Promise<{ ran: number; failed: number; late: number }> {
  let ran = 0;
  let failed = 0;
  for (const id of await claimDueDestinations(now)) {
    const result = await runDestination(id, new Date()).catch((e: Error) => ({ ok: false, error: e.message }));
    ran++;
    if (!result.ok) failed++;
  }
  return { ran, failed, late: await tellOwnersOfLateBackups(now) };
}

let timer: ReturnType<typeof setInterval> | null = null;

export function startBackupSweep(): void {
  if (timer) return;
  const run = () =>
    // SKIP-IF-BUSY OK: a timer tick; the holder sweeps and the next tick finds what is still due
    runExclusive("platform.backup-sweep", async () => {
      await sweepBackups();
    }).catch((err) => console.error("[backup-sweep] failed:", (err as Error).message));
  void run();
  timer = setInterval(run, SWEEP_EVERY_MS);
}

/** Boot, once: the self-rescheduling ticks this sweep replaces are dropped, and
 *  zips left in the old default folder are moved into the kept one. */
export async function dropLegacyBackupTicks(): Promise<number> {
  const { backupFolderRoot, moveLegacyBackups } = await import("./backup-folder-root.js");
  await moveLegacyBackups(backupFolderRoot({ BACKUP_FS_ROOT: process.env.BACKUP_FS_ROOT, COBBLR_FILES_ROOT: process.env.COBBLR_FILES_ROOT })).catch((e: Error) =>
    console.warn("[backup] could not move zips from the old folder:", e.message),
  );
  const { rows } = await sql<{ id: string }>`delete from core_queue_jobs where queue = 'backup-destination' returning id`.execute(meta);
  return rows.length;
}
