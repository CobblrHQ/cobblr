// The commands modules bring: a sentence, what it would do, and the action it
// proposes (platform-contract module-commands.ts). The kernel keeps the list
// and says which of them a workspace has; core-ai matches and draws the card.

import type { ModuleComputedCommand } from "@cobblr/platform-contract/module-commands";
import { PLATFORM_OWNER } from "@cobblr/platform-contract/platform-commands";
import { get as moduleManifest } from "../modules/registry.js";
import { actionOwner, enabledActionOwners } from "./actions.js";
import { PLATFORM_ACTIONS } from "./platform-actions.js";

const commands = new Map<string, ModuleComputedCommand>();

const WRITE_ENDPOINT = { create: "createEndpoint", update: "updateEndpoint", delete: "deleteEndpoint" } as const;

/** Why this command can't be registered, or null. */
function refusal(command: ModuleComputedCommand): string | null {
  const owner = /^([a-z0-9-]+):[a-z0-9-]+$/.exec(command.id)?.[1];
  if (!owner) return "its id must be \"<module>:<what>\"";
  const manifest = moduleManifest(owner);
  if (!manifest) return `no module called "${owner}" is loaded`;
  // A `g` or `y` expression remembers where it stopped, so the same sentence
  // would match every second time it is asked.
  if (command.match.global || command.match.sticky) return "its match must not carry the g or y flag";
  if (!command.proposes.length) return "it says no action it proposes";
  for (const p of command.proposes) {
    if ("action" in p) {
      const [of] = p.action.split(":");
      if (of !== owner && of !== PLATFORM_OWNER) return `it proposes ${p.action}, which is another module's: that module brings its own command`;
      const known = of === PLATFORM_OWNER ? PLATFORM_ACTIONS.some((a) => a.id === p.action) : manifest.exposes.actions.some((a) => a.id === p.action);
      if (!known) return `it proposes ${p.action}, and there is no such action`;
      continue;
    }
    const kind = manifest.provides.entityKinds.find((k) => k.id === p.kind);
    if (!kind) return `it proposes to ${p.write} ${p.kind}, which is not a kind of ${owner}`;
    if (!kind[WRITE_ENDPOINT[p.write]]) return `it proposes to ${p.write} ${p.kind}, which declares no ${WRITE_ENDPOINT[p.write]}`;
  }
  const held = commands.get(command.id);
  if (held && held !== command) return "that id is taken";
  return null;
}

export function registerCommand(command: ModuleComputedCommand): void {
  const why = refusal(command);
  if (why) throw new Error(`[commands] ${command.id} refused: ${why}`);
  commands.set(command.id, command);
}

export async function commandsHere(orgId: string): Promise<ModuleComputedCommand[]> {
  if (!commands.size) return [];
  const on = await enabledActionOwners(orgId);
  return [...commands.values()]
    .filter((c) => {
      const owner = c.id.slice(0, c.id.indexOf(":"));
      return on.has(owner) && c.proposes.every((p) => !("action" in p) || on.has(actionOwner({ id: p.action, module_name: p.action.slice(0, p.action.indexOf(":")) })));
    })
    .sort((a, b) => (a.id < b.id ? -1 : 1));
}
