import { ActionRefusal } from "@cobblr/platform-contract/action-refusal";

export interface CustodyChange {
  trx: unknown;
  orgId: string;
  partId: string;
  ownerRef: string | null;
  sourceKind?: string | null;
  sourceId?: string | null;
  delta: number;
  operationId?: string;
  operationKey?: string;
}
let writer: ((change: CustodyChange) => Promise<void>) | undefined;
export function registerStockCustodyWriter(write: (change: CustodyChange) => Promise<void>): void {
  writer = write;
}
export async function recordStockCustody(change: CustodyChange): Promise<void> {
  if (!writer) throw new ActionRefusal("Customer stock needs its custody receipt available.");
  await writer(change);
}

export interface StockTargetCustomer { kind: string; id: string }
const targetCustomers = new Map<string, (trx: unknown, id: string) => Promise<StockTargetCustomer | null>>();
export function registerStockTargetCustomer(kind: string, read: (trx: unknown, id: string) => Promise<StockTargetCustomer | null>): void {
  targetCustomers.set(kind, read);
}
export async function stockTargetCustomer(trx: unknown, kind: string, id: string): Promise<StockTargetCustomer | null> {
  return await targetCustomers.get(kind)?.(trx, id) ?? null;
}
