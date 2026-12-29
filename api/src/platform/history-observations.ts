import { AsyncLocalStorage } from "node:async_hooks";
import type { ActivityRef } from "./activity.js";

const observedWrites = new AsyncLocalStorage<ReadonlyArray<Set<string>>>();

export function watchingHistoryWrites<T>(writes: Set<string>, fn: () => T): T {
  return observedWrites.run([...(observedWrites.getStore() ?? []), writes], fn);
}

export function historyRefKey(ref: ActivityRef): string {
  return `${ref.module}:${ref.entityType}:${ref.entityId}`;
}

/** Admission counts for an action's fallback sentence; observers still hear
 * about an explanation only after its actual history write succeeds. */
export function noteHistoryWrite(ref: ActivityRef): void {
  for (const writes of observedWrites.getStore() ?? []) writes.add(historyRefKey(ref));
}
