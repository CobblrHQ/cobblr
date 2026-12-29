// What a person may read of an activity line's diff (#7921, class 1).
//
// An edit's line keeps the record's whole earlier row (version_before,
// activity.ts lineOf) and what each field changed from and to, every field
// alike, so a line read raw tells its reader whatever the record holds: an
// owner-only description, an asset's serial, a field hidden from them since.
// The workspace's feed filtered each line for its reader; "what I did" and a
// person's own data export read the same lines raw, so a member who renamed a
// part read back the part's private fields in their own activity.
//
// So every door that hands a person activity lines takes their diffs through
// readableHistory: the fields that person may not read on that kind are left
// out of the line and its changes, and the earlier row never leaves at all.
// lint:activity-diffs-are-read-for-their-reader finds a file that reads
// activity_log's diff without it (a raw read for code's own use says why on a
// `// history-raw:` line).
import { historyVisibilityForKind } from "./history-restore.js";
import { publicHistoryDiff } from "./record-history.js";

/** One activity line as its door read it. `kind` is the record's kind where the door knows it better than its module and type. */
export interface HistoryRow {
  module_name: string | null;
  entity_type: string;
  diff: unknown;
  kind?: string | null;
}

/** The fields `viewer` may not read on each row, in the rows' order. */
export async function hiddenForRows(orgId: string, viewer: { userId: string; role: string }, rows: HistoryRow[]): Promise<ReadonlySet<string>[]> {
  const byKind = new Map<string, ReturnType<typeof historyVisibilityForKind>>();
  const kindOf = (r: HistoryRow) => r.kind || (r.module_name ? `${r.module_name}:${r.entity_type}` : r.entity_type);
  for (const r of rows) if (!byKind.has(kindOf(r))) byKind.set(kindOf(r), historyVisibilityForKind(orgId, kindOf(r), viewer.userId, viewer.role));
  return Promise.all(rows.map(async (r) => (await byKind.get(kindOf(r))!)(r.diff)));
}

/** Each row's diff as `viewer` may read it, in `orgId`, in the rows' order. */
export async function readableHistory(orgId: string, viewer: { userId: string; role: string }, rows: HistoryRow[]): Promise<unknown[]> {
  const hidden = await hiddenForRows(orgId, viewer, rows);
  return rows.map((r, n) => publicHistoryDiff(r.diff, hidden[n]!));
}
