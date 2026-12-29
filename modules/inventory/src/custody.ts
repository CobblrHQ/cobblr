import { ActionRefusal, platform } from "@cobblr/platform-contract";
import { stockTargetCustomer } from "@cobblr/platform-contract/stock-custody";
import type { OwnerColumns } from "./owner.js";

export async function assertTargetOwner(trx: unknown, owner: OwnerColumns, target: { target_module: string; target_entity_type: string; target_entity_id: string }): Promise<void> {
  if (!owner.owner_name) return;
  const kind = target.target_entity_type.includes(":") ? target.target_entity_type : `${target.target_module}:${target.target_entity_type}`;
  const customer = kind.split(":")[0] === target.target_module ? await platform().recordAccess.enforcingRead(null, trx, (db) => stockTargetCustomer(db, kind, target.target_entity_id)).catch(() => null) : null;
  if (!customer || !owner.owner_id || customer.id !== owner.owner_id || customer.kind !== owner.owner_kind) {
    throw new ActionRefusal("Customer stock is reserved and used only for a job with the same confirmed customer.");
  }
}
