// A stock write that crosses a module boundary says what asking twice does
// (#9990, ARCH-02, TRUTH-16, TRUTH-17).
//
// Another module changes a part's count by asking the inventory action. A
// request can be asked twice (a lost reply, a restart, a retry), and a write
// that cannot tell its second ask from a new one puts stock on the shelf, or
// takes it off, twice. So no module writes stock without a key, and the type
// is the refusal: there is no way to call this without one.
//
//  - operationKey: the write takes stock OFF, and a repeat answers what the
//    first ask took (the ledger line carries the key).
//  - operationId: the write goes either way, and a repeat changes nothing.
//  - once: the source (a print, a job, a line) does this once, and a repeat
//    for the same source and direction changes nothing.

import type { Kysely } from "kysely";
import { platform } from "@cobblr/platform-contract";

export type StockWriteKey =
  | { operationKey: string; sourceKind: string; sourceId: string }
  | { operationId: string }
  | { once: true; sourceKind: string; sourceId: string };

export interface StockWrite {
  orgId: string;
  /** Plain rule for an automatic stock change, when more specific than its parent event. */
  why?: string;
  userId: string | null;
  /** What asked: the event the write is told as. */
  event: { name: string; payload?: Record<string, unknown>; at?: string; authMethod?: "session" | "system" };
  entity?: { kind: string; id: string };
  /** The inventory action's own arguments (partId, delta, reason, draws, unit, restock...). */
  args: Record<string, unknown>;
  key: StockWriteKey;
}

/** What a key puts on the call: the keys that are arguments, and the one that rides on the event. */
export function stockWriteCall(w: StockWrite): { args: Record<string, unknown>; payload: Record<string, unknown> } {
  const k = w.key;
  if (!k) throw new Error("A stock write from another module needs a key that says what asking twice does.");
  const payload = { ...(w.event.payload ?? {}) };
  if ("operationId" in k) {
    if (typeof k.operationId !== "string" || !k.operationId) throw new Error("A stock write needs a real operation id.");
    payload.operationId = k.operationId;
    return { args: w.args, payload };
  }
  if (!k.sourceKind || !k.sourceId) throw new Error("A stock write keyed to a source needs the source's kind and id.");
  if ("operationKey" in k) return { args: { ...w.args, operationKey: k.operationKey, sourceKind: k.sourceKind, sourceId: k.sourceId }, payload };
  return { args: { ...w.args, once: true, sourceKind: k.sourceKind, sourceId: k.sourceId }, payload };
}

/** Ask inventory to change stock, from another module, with a key. */
export async function stockWrite(w: StockWrite): Promise<unknown> {
  const { args, payload } = stockWriteCall(w);
  return platform().activity.decision(w.why ?? platform().activity.context().reason?.rule ?? `The ${w.event.name.replace(/[._:-]/g, " ")} event requires this stock movement; its saved operation key prevents applying it twice.`, () => platform().actions.invoke("inventory:adjust-stock", {
    orgId: w.orgId,
    userId: w.userId,
    ...(w.entity ? { entity: w.entity } : {}),
    event: {
      name: w.event.name,
      payload,
      actor: { user_id: w.userId, display_name: null, auth_method: w.event.authMethod ?? "session" },
      timestamp: w.event.at ?? new Date().toISOString(),
      trigger_type: "event",
    },
    args,
  }), w.orgId);
}

export type StockReceiptQuestion = { partId: string } & ({ operationId: string } | { operationKey: string }
  /** Everything one source moved, net, wherever it was taken from. */
  | { sourceKind: string; sourceId: string });
export interface StockReceiptAnswer {
  receipt: boolean;
  delta: string | null;
  /** False when missing evidence proves nothing: the part is gone and took its
   *  history with it, or another system keeps its count, so Cobblr moves none. */
  comparable: boolean;
}
export type StockReceiptReader = (db: Kysely<unknown>, questions: readonly StockReceiptQuestion[]) => Promise<StockReceiptAnswer[]>;
let receiptReader: StockReceiptReader | undefined;
export function registerStockReceiptReader(reader: StockReceiptReader): void { receiptReader = reader; }
export async function readStockReceipts(db: Kysely<unknown>, questions: readonly StockReceiptQuestion[]): Promise<StockReceiptAnswer[]> {
  if (questions.length > 500) throw new Error("Stock receipt questions are limited to 500.");
  if (!receiptReader) throw new Error("Stock receipt reader is unavailable.");
  if (!questions.length) return [];
  return receiptReader(db, questions);
}
