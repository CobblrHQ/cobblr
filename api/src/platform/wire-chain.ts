import { AsyncLocalStorage } from "node:async_hooks";

export const MAX_WIRE_CHAIN_ACTIONS = 5000;
export const MAX_WIRE_FAN_OUT = 1000;
export const MAX_WIRE_CHAIN_DEPTH = 8;

export class WireChainRefusal extends Error {}

interface Chain {
  budget: { actions: number };
  depth: number;
  path: readonly string[];
}

const chain = new AsyncLocalStorage<Chain>();

export function checkWireFanOut(count: number): void {
  if (count > MAX_WIRE_FAN_OUT) throw new WireChainRefusal(`Automation fan-out exceeds ${MAX_WIRE_FAN_OUT}; narrow its records or linked targets.`);
}

export async function runWireChain<T>(work: () => Promise<T>): Promise<T> {
  const parent = chain.getStore();
  const depth = (parent?.depth ?? 0) + 1;
  if (depth > MAX_WIRE_CHAIN_DEPTH) throw new WireChainRefusal("Automation chain exceeds 8 events; check for a loop.");
  return chain.run({ budget: parent?.budget ?? { actions: 0 }, depth, path: parent?.path ?? [] }, work);
}

export async function runWireAction<T>(key: string, work: () => Promise<T>): Promise<T> {
  const current = chain.getStore();
  if (!current) throw new Error("Automation action needs a chain budget");
  if (current.path.includes(key)) throw new WireChainRefusal("Automation loop: this action on this record is already running.");
  if (current.budget.actions >= MAX_WIRE_CHAIN_ACTIONS) throw new WireChainRefusal(`Automation chain exceeds ${MAX_WIRE_CHAIN_ACTIONS} actions; narrow its records.`);
  current.budget.actions++;
  return chain.run({ ...current, path: [...current.path, key] }, work);
}

export function wireChainSnapshot(): Chain | null {
  return chain.getStore() ?? null;
}

/** Runs work inside the chain saved with an event, never the caller's: a queue
 *  delivers one record's events together, whoever happens to drain it. */
export function insideWireChain<T>(saved: unknown, work: () => T): T {
  return chain.run(saved as Chain, work);
}

export function restoreWireChain<T>(saved: Chain | null, work: () => Promise<T>): Promise<T> {
  if (chain.getStore() || !saved) return work();
  return chain.run(saved, work);
}
