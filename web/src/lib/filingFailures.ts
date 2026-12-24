// Why a scan was not filed, kept on its own card.
//
// A failed Add was a toast that faded, over a card still offering the very
// button that had failed. The reason stays with the row it is about, whichever
// button filed it (its own Add, the session's, a selection), until the next try
// or a change of list (#10073). In memory only: a reload reads the inbox again,
// and a row whose list is gone comes back routed somewhere that is here.
import { useSyncExternalStore } from "react";

const reasons = new Map<string, string>();
const listeners = new Set<() => void>();
const tell = () => listeners.forEach((l) => l());

export function noteFilingFailure(itemId: string, reason: string): void {
  reasons.set(itemId, reason);
  tell();
}

export function clearFilingFailure(itemId: string): void {
  if (reasons.delete(itemId)) tell();
}

export function useFilingFailure(itemId: string): string | null {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => reasons.get(itemId) ?? null,
  );
}
