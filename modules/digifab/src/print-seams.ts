// What a family adds to the core's printer pages without the core importing it: a family registers a
// hook when it is registered, and the core runs whatever was registered. (lint:core-imports-no-family)

export interface BedClearer {
  name: string;
  userId: string | null;
}
type BedClearHook = (orgId: string, connectionId: string, deviceId: string, who: BedClearer) => Promise<void>;
const bedClearHooks: BedClearHook[] = [];

/** Run when a person says a printer's bed is clear. A hook that throws never stops the bed being cleared. */
export function onBedClear(hook: BedClearHook): void {
  bedClearHooks.push(hook);
}
export async function runBedClearHooks(orgId: string, connectionId: string, deviceId: string, who: BedClearer): Promise<void> {
  for (const hook of bedClearHooks) {
    try {
      await hook(orgId, connectionId, deviceId, who);
    } catch {
      /* a missing extra never blocks the bed */
    }
  }
}

type HistoryEntry = { id: string; connection_id?: string | null; device_id?: string | null; at: string };
type HistoryDecorator<Db> = (db: Db, items: HistoryEntry[]) => Promise<Map<string, unknown>>;
const historyDecorators = new Map<string, HistoryDecorator<never>>();

/** Add a field to every print in the history list: `field` is set to what the decorator returns for that print's id. */
export function decorateHistoryWith<Db>(field: string, decorator: HistoryDecorator<Db>): void {
  historyDecorators.set(field, decorator as HistoryDecorator<never>);
}
export async function decorateHistory<Db>(db: Db, items: Array<HistoryEntry & Record<string, unknown>>): Promise<void> {
  for (const [field, decorate] of historyDecorators) {
    try {
      const found = await (decorate as HistoryDecorator<Db>)(db, items);
      for (const item of items) item[field] = found.get(item.id) ?? null;
    } catch {
      /* the list reads without it */
    }
  }
}
