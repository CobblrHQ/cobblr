import { AsyncLocalStorage } from "node:async_hooks";
import type { RecordBlock } from "./index.js";

interface Disposition {
  orgId: string;
  subjectId: string;
  /** The record that decided, as the stock write names its source. */
  source: { kind: string; id: string };
  qty: number;
  holds: readonly string[];
}
const current = new AsyncLocalStorage<Disposition & { active: boolean }>();

/** Only the server executing a saved decision grants this scope; request arguments cannot grant it. */
export async function withQualityDisposition<T>(decision: Disposition, work: () => Promise<T>): Promise<T> {
  const scope = { ...decision, active: true };
  try { return await current.run(scope, work); } finally { scope.active = false; }
}

export function dispositionFor(orgId: string, subjectId: string): Disposition | undefined {
  const d = current.getStore();
  return d?.active && d.orgId === orgId && d.subjectId === subjectId ? d : undefined;
}

export function outsideDisposition(orgId: string, subjectId: string, blocks: readonly RecordBlock[]): RecordBlock[] {
  const d = dispositionFor(orgId, subjectId);
  return blocks.filter((b) => !(d && b.source.kind === "quality:hold" && d.holds.includes(b.source.id)));
}
