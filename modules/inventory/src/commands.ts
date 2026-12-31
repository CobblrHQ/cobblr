// The sentences inventory answers by looking at the parts first, with no AI
// (platform-contract module-commands.ts). Registered beside the actions they
// propose, in api/action-handlers.ts.

import type { ModuleComputedCommand } from "@cobblr/platform-contract/module-commands";
import { STOCK_ASK, findStockTarget, stockAskSaid, stockChangeSaid } from "./stock-change.js";

export const commands: ModuleComputedCommand[] = [
  {
    id: "inventory:add-stock",
    // A number is what makes it a count change: "add a place called Blue bin"
    // is another command's (#8868).
    match: STOCK_ASK,
    template: "add {n} {part}",
    description: "Add to the count of one part, found by its name and, when said, its place.",
    proposes: [{ action: "inventory:adjust-stock" }],
    async plan({ read, message }) {
      const t = await findStockTarget(read, message);
      if (t?.kind !== "one") return null;
      return {
        summary: stockChangeSaid(t.part, t.ask.delta),
        operations: [{ tool: "action", entity_kind: "inventory:part", entity_id: t.part.id, action_id: "inventory:adjust-stock", payload: { partId: t.part.id, delta: t.ask.delta } }],
      };
    },
    // A stock change that found no single part: say which ones fit, or that
    // none does, rather than "use + New" (#8868). Parts left unread are
    // core-ai's to say, with how many.
    async instead({ read, message }) {
      const t = await findStockTarget(read, message);
      return t?.kind === "many" || t?.kind === "none" ? stockAskSaid(t) : null;
    },
  },
];
