// Finding a record by name: what a plan is for, and the gauge a check was read
// with. Only kinds of modules that are on answer.

import { platform, type EntityViewer } from "@cobblr/platform-contract";
import { searchStock } from "@cobblr/platform-contract/stock-search";

export interface Pick {
  kind: string;
  id: string;
  title: string;
  subtitle: string | null;
}

// Stock answers from every collection the workspace keeps it in; these are the
// other kinds each question reaches.
const ALSO = {
  subject: ["builds:build"],
  // A gauge is a thing the shop owns: a tool it lends out, a machine, or a part.
  gauge: ["assets:asset", "machines:machine"],
} as const;

export async function pick(orgId: string, what: keyof typeof ALSO, q: string, viewer: EntityViewer): Promise<Pick[]> {
  const others = await platform().db.fanOut<string, Pick[]>(orgId, ALSO[what], async (kind) => {
    try {
      const { items } = await platform().entities.list(orgId, kind, { q, limit: 8 }, viewer);
      return items.map((e) => ({ kind: e.kind, id: e.id, title: e.title, subtitle: e.subtitle ?? null }));
    } catch {
      return []; // the module is off
    }
  });
  const stock = await searchStock(orgId, q, viewer, { adjustAction: "inventory:adjust-stock" }).catch(() => []);
  return [...others.flat(), ...stock.slice(0, 8).map((s) => ({ kind: s.kind, id: s.id, title: s.title, subtitle: s.subtitle ?? null }))];
}
