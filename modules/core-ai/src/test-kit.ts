// For tests only: every command a sentence can meet, core-ai's own and the
// ones the modules bring, read from each module's src/commands.ts (where the
// contract says they live), so the corpus is judged against all of them with
// no api running.
import { existsSync, readdirSync } from "node:fs";
import { pathToFileURL } from "node:url";
import type { ModuleComputedCommand } from "@cobblr/platform-contract/module-commands";
import { commandsFor, type ComputedCommand } from "./computed-commands.js";

const MODULES = new URL("../../", import.meta.url);

async function read(): Promise<ModuleComputedCommand[]> {
  const out: ModuleComputedCommand[] = [];
  for (const dir of readdirSync(MODULES).sort()) {
    const file = new URL(`${dir}/src/commands.ts`, MODULES);
    if (!existsSync(file)) continue;
    out.push(...((await import(/* @vite-ignore */ pathToFileURL(file.pathname).href)) as { commands: ModuleComputedCommand[] }).commands);
  }
  return out;
}

export const broughtByModules: ModuleComputedCommand[] = await read();

/** The one command a sentence is offered in a workspace with every module on.
 *  Two that both claim it is a choice nobody has decided on: name a winner
 *  (`over`), or give the sentence its own test. */
export function computedCommandFor(message: string): ComputedCommand | null {
  const claims = commandsFor(message, broughtByModules);
  if (claims.length > 1) throw new Error(`"${message}" is claimed by ${claims.map((c) => c.id).join(" and ")}`);
  return claims[0] ?? null;
}
