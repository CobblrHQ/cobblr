// What a change would set off that waits for a person, before Cobb makes it.
//
// At Changes: Auto an edit applies by itself because it can be undone. An
// automation the edit starts may send a message or start a machine, and that
// does not come back with it. So a change that would set one off is a card
// that says so. The server decides which automations those are
// (platform/wires-set-off.ts); nothing here lists fields or actions.

import type { WorkspaceApi } from "@cobblr/workspace-tools";
import type { WriteRequest } from "./chat-ledger.js";

/** More records than this are asked about by their kind alone, so the address
 *  stays short; the server then counts every collection's automations. */
const IDS_AT_MOST = 50;

/** The labels of the automations these writes would set off, or null when
 *  that could not be asked. */
export async function setsOff(api: Pick<WorkspaceApi, "request">, ws: readonly WriteRequest[]): Promise<string[] | null> {
  const asks = new Map<string, Set<string>>();
  for (const w of ws) {
    // An action on a record changes it; one with no record changes nothing an automation waits on.
    if (w.tool === "action" && !w.entity_kind) continue;
    const change = w.tool === "action" ? "update" : w.tool;
    const names = w.tool === "update" ? Object.keys(w.fields ?? {}) : [];
    const ask = `change=${change}${w.entity_kind ? `&kind=${encodeURIComponent(w.entity_kind)}` : ""}${names.length ? `&fields=${encodeURIComponent(names.join(","))}` : ""}`;
    const ids = asks.get(ask) ?? new Set<string>();
    asks.set(ask, ids);
    // A record nobody named could be in any collection, and so could the rest with it.
    if (change !== "create") ids.add(w.entity_id ?? "");
  }
  const labels = new Set<string>();
  for (const [ask, ids] of asks) {
    const named = ids.size > 0 && ids.size <= IDS_AT_MOST && !ids.has("");
    const r = await api.request("GET", `/bindings/set-off?${ask}${named ? `&ids=${encodeURIComponent([...ids].join(","))}` : ""}`).catch(() => null);
    if (!r || r.status >= 400) return null;
    const items = (r.body as { items?: Array<{ wire_id?: unknown; label?: unknown }> }).items ?? [];
    for (const i of items) if (typeof i.wire_id === "string" && typeof i.label === "string") labels.add(i.label);
  }
  return [...labels];
}

/** Said on the card, after what the change is. */
export function setsOffSentence(labels: readonly string[]): string {
  if (!labels.length) return "";
  const shown = labels.slice(0, 3).map((l) => `“${l}”`);
  const more = labels.length - shown.length;
  return `. An automation may then run ${shown.join(" and ")}${more > 0 ? ` and ${more} more` : ""}`;
}
