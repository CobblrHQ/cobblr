import { randomUUID } from "node:crypto";
import { currentBecause, currentChainId } from "../lib/request-context.js";

export function queuedPayload(payload: Record<string, unknown>): Record<string, unknown> {
  return { __cobblr_queue_v1: { chain: currentChainId() ?? randomUUID(), rule: currentBecause()?.rule, payload } };
}

export function readQueuedPayload(stored: Record<string, unknown>): { chain?: string; rule?: string; payload: Record<string, unknown> } {
  const box = stored.__cobblr_queue_v1;
  if (Object.keys(stored).length === 1 && box && typeof box === "object") {
    const value = box as { chain?: unknown; rule?: unknown; payload?: unknown };
    if (typeof value.chain === "string" && value.payload && typeof value.payload === "object" && !Array.isArray(value.payload)) {
      return { chain: value.chain, ...(typeof value.rule === "string" ? { rule: value.rule } : {}), payload: value.payload as Record<string, unknown> };
    }
  }
  return { payload: stored };
}
