// The module collections that hold registered record kinds, for the scope
// `records:*` (scopes.ts). Read from the kind registry and kept a minute.

import { listKinds } from "../platform/entities.js";
import { setRecordCollections } from "./scopes.js";

const TTL_MS = 60_000;
let loadedAt = 0;
let loading: Promise<void> | null = null;

/** The collection each registered kind's endpoints live under, as "<module>/<collection>". */
export function collectionsOfKinds(kinds: Array<{ module_name: string; instance_name?: string; endpoints: Record<string, string | undefined> | null }>): string[] {
  const out = new Set<string>();
  for (const k of kinds) {
    if (k.instance_name || !k.endpoints) continue;
    for (const ep of Object.values(k.endpoints)) {
      const first = typeof ep === "string" ? ep.split("/").filter(Boolean)[0] : undefined;
      if (first && !first.startsWith(":")) out.add(`${k.module_name}/${first}`);
    }
  }
  return [...out];
}

export async function primeRecordCollections(): Promise<void> {
  if (Date.now() - loadedAt < TTL_MS) return;
  loading ??= (async () => {
    setRecordCollections(collectionsOfKinds(await listKinds()));
    loadedAt = Date.now();
  })().finally(() => {
    loading = null;
  });
  await loading;
}
