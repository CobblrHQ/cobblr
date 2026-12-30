// The sentences core-locations answers by looking at the places first, with no
// AI (platform-contract module-commands.ts). Registered beside the actions, in
// api/handlers.ts.

import type { CommandOperation, ModuleComputedCommand } from "@cobblr/platform-contract/module-commands";
import { readScoped } from "@cobblr/platform-contract/scoped-records";

const PLACE = "core-locations:location";

export const commands: ModuleComputedCommand[] = [
  {
    id: "core-locations:empty-places",
    // "Empty" must be SAID. Everything numbered in a run is empty the moment
    // it is made, and a person who just created sixty shelves has not asked
    // for them back.
    match: /\b(delete|remove|clear|clean\s*up|get\s+rid\s+of)\s+(the\s+)?empty\s+\w+/i,
    template: "delete empty places",
    description: "Find places with nothing inside them and nothing filed in them.",
    proposes: [{ write: "delete", kind: PLACE }],
    async plan({ read, selectionIds }) {
      const scan = await readScoped(read);
      if (!scan?.whole) return null;
      // Anything that is somebody's scope is not empty, whatever kind it is:
      // a rack holding shelves, a bin holding parts.
      const occupied = new Set<string>();
      for (const k of scan.kinds) for (const row of k.rows) if (row.scope) occupied.add(row.scope);
      // Places only. A part with nothing inside it is not an empty place: the
      // first version read every kind that sits somewhere as a container, and
      // offered to delete every part there was.
      const places = scan.kinds.find((k) => k.id === PLACE)?.rows ?? [];
      // No place inside another: a flat list has never been offered this, since
      // nothing in it says these are places things are put into.
      const own = new Set(places.map((r) => r.id));
      if (!places.some((r) => r.scope && own.has(r.scope))) return null;
      const operations: CommandOperation[] = [];
      const names: string[] = [];
      for (const row of places) {
        if (occupied.has(row.id)) continue;
        if (selectionIds?.length && !selectionIds.includes(row.id) && !selectionIds.includes(row.scope)) continue;
        operations.push({ tool: "delete", entity_kind: PLACE, entity_id: row.id, payload: {} });
        names.push(row.title);
      }
      if (!operations.length) return null;
      const shown = names.slice(0, 4).join(", ");
      const more = names.length > 4 ? ` and ${names.length - 4} more` : "";
      return {
        summary: `Delete ${names.length} empty place${names.length === 1 ? "" : "s"} (${shown}${more}). Nothing is inside ${names.length === 1 ? "it" : "them"}.`,
        operations,
      };
    },
  },
];
