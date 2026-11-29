// Shared "queue a label for printing" helper. Used by bulk-print
// flows on LocationsPage / AssetsPage / MachinesPage / PartsListPage,
// and by single-print flows on each entity's detail page.
//
// The flow is two steps:
//   1. Mint (or reuse) a QR scan token via labels' QR half.
//   2. POST to the labels queue with the QR url + description.
// Both calls are scoped to the workspace slug + need a bearer token.
//
// Pulled out of LocationsPage's inline implementation per
// 2026-05-25-audit.md S4 (bulk-print parity).

import { ApiError, request } from "./api/client";
import { errorSentence } from "@cobblr/platform-web";

export interface QueueLabelInput {
  slug: string;
  entityKind: string; // e.g. "core-locations:location"
  entityId: string;
  /** What text shows on the label. Falls back to "Item" if blank. */
  description: string;
  /** Logical (module, type) pair the labels queue uses to attribute
   *  prints. e.g. ("core-locations", "location"). Inferred from
   *  entityKind if not supplied. */
  module_name?: string;
  entity_type?: string;
  qty?: number;
}

/** Mint (or reuse an existing active) QR token for the entity, then
 *  enqueue a label-print row. Throws on the first failure; callers loop +
 *  track success/fail per entity.
 *
 *  Both go through the api client (request), never a bare fetch: a write sent
 *  again while its outcome is unknown carries the same Idempotency-Key, so a
 *  print whose reply was lost, pressed again, is one label in the queue, not
 *  two out of the printer; and one made offline is kept and sent when the
 *  connection is back (#4115). */
export async function queueLabel(input: QueueLabelInput): Promise<void> {
  const { slug, entityKind, entityId, description } = input;
  // 1. Reuse an active token so repeated bulk prints do not litter the table.
  //    The server hands back scan_url, the full URL to encode, built from the
  //    workspace's effective base. Never guess the origin here.
  const list = await request<{ items: Array<{ scan_url: string; revoked_at: string | null }> }>(
    "GET",
    `/orgs/${slug}/modules/labels/qr/tokens?entity_kind=${encodeURIComponent(entityKind)}&entity_id=${encodeURIComponent(entityId)}`,
  ).catch(() => null);
  let scanUrl = list?.items.find((t) => !t.revoked_at)?.scan_url ?? null;
  if (!scanUrl) {
    const minted = await request<{ scan_url: string }>("POST", `/orgs/${slug}/modules/labels/qr/tokens`, {
      entity_kind: entityKind,
      entity_id: entityId,
      mode: "navigate",
      auth: "session",
    });
    scanUrl = minted.scan_url;
  }
  // 2. Push to the labels queue. module_name + entity_type come from
  //    "<module>:<kind>" unless overridden ("core-locations:location" gives
  //    "core-locations", "location").
  const [defaultModule, defaultType] = entityKind.split(":");
  try {
    await request("POST", `/orgs/${slug}/modules/labels/queue`, {
      module_name: input.module_name ?? defaultModule,
      entity_type: input.entity_type ?? defaultType,
      entity_id: entityId,
      qr_payload: scanUrl,
      description: description || "Item",
      qty: input.qty ?? 1,
    });
  } catch (err) {
    // Already queued: the label is there, which is what was asked.
    if (err instanceof ApiError && err.status === 409) return;
    throw err;
  }
}

/** Bulk variant — queues N labels sequentially. Returns counts so
 *  the caller can toast appropriately. Stops aggregating errors past
 *  the first 3 to keep the toast readable. */
export async function queueLabelsBulk(
  inputs: QueueLabelInput[],
): Promise<{ ok: number; fail: number; errors: string[] }> {
  let ok = 0;
  let fail = 0;
  const errors: string[] = [];
  for (const input of inputs) {
    try {
      await queueLabel(input);
      ok++;
    } catch (err) {
      fail++;
      if (errors.length < 3) errors.push(errorSentence(err));
    }
  }
  return { ok, fail, errors };
}
