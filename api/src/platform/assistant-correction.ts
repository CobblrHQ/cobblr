import { readListArg } from "@cobblr/platform-contract";
import { meta } from "../db/meta.js";
import { connectionOfToken } from "./assistant-start.js";

export interface CorrectionLine {
  action: string;
  occurred_at: Date;
  user_id: string | null;
  api_token_id: string | null;
}

export function correctionIsRecent(lines: readonly CorrectionLine[], userId: string, now = Date.now()): boolean {
  if (lines.length < 1) return false;
  const first = lines[0]!;
  const age = now - new Date(first.occurred_at).getTime();
  return lines.slice(1).every(line => line.user_id === userId && !/(^deleted$|_deleted$)/.test(line.action)) && /(^created$|_created$)/.test(first.action) && first.user_id === userId && age >= 0 && age < 24 * 3_600_000;
}

export async function mayCorrectRecord(orgId: string, userId: string, tokenId: string | null | undefined, kind: string, ids: readonly string[]): Promise<boolean> {
  if (ids.length !== 1 || !tokenId) return false;
  const connection = await connectionOfToken(tokenId);
  if (!connection) return false;
  const colon = kind.indexOf(":");
  if (colon < 1) return false;
  const { baseKindOf } = await import("./entities.js");
  const base = await baseKindOf(orgId, kind);
  const [baseModule, baseType] = base.split(":");
  const lines = await meta.selectFrom("activity_log").select(["action", "occurred_at", "user_id", "api_token_id"])
    .where("org_id", "=", orgId).where(eb => eb.or([
      eb.and([eb("module_name", "=", kind.slice(0, colon)), eb("entity_type", "=", kind.slice(colon + 1))]),
      eb.and([eb("module_name", "=", baseModule ?? ""), eb("entity_type", "=", baseType ?? "")]),
    ])).where("entity_id", "=", ids[0]!).where("action", "<>", "explained").orderBy("id").execute();
  if (!correctionIsRecent(lines, userId)) return false;
  for (const token of new Set(lines.map(line => line.api_token_id))) {
    const creator = await connectionOfToken(token);
    if (creator?.kind !== connection.kind || creator.id !== connection.id) return false;
  }
  return true;
}

export async function mayCorrectMove(asker: { orgId: string; userId: string; apiTokenId?: string | null }, args: Record<string, unknown> | null): Promise<boolean> {
  if (!args) return false;
  const ids = readListArg(args, "ids");
  if (ids.length !== 1) return false;
  const { findInstance } = await import("./instances.js");
  const { getMover, instancesHolding } = await import("./move-records.js");
  let from: { name: string; module: string };
  if (typeof args.from === "string" && args.from.trim()) {
    const found = await findInstance(asker.orgId, args.from);
    if ("error" in found) return false;
    from = found;
  } else {
    if (typeof args.to !== "string") return false;
    const to = await findInstance(asker.orgId, args.to);
    if ("error" in to) return false;
    const found = await instancesHolding(asker.orgId, to.module, ids);
    if ("error" in found) return false;
    from = { name: found.instance, module: to.module };
  }
  const mover = getMover(from.module);
  return !!mover && mayCorrectRecord(asker.orgId, asker.userId, asker.apiTokenId, mover.kindFor(from.name), ids);
}
