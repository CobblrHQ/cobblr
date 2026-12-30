// The offer a sentence gets: the plan of the one command that claims it, or,
// when commands of two modules both do and neither says it wins, the choice
// between their plans.
//
// The choice is a plan with sections, one per command, so the card that draws
// several destinations draws it: each has its own Do this. `pick_one` is what
// is different: they answer the same sentence, so doing one is the answer,
// and there is no Do all.

import { countOf } from "@cobblr/platform-contract/plural";
import type { CodePlan } from "./api/plan-card.js";
import type { CommandAsk, ComputedCommand, ComputedPlan } from "./computed-commands.js";

/** The id a choice is offered under. A run of it names a command as its
 *  section, and runs that one. */
export const CHOICE = "choice";

/** Cards kept from before a command moved to its module still name it as it
 *  was called then. */
const ONCE_CALLED: Record<string, string> = { "add-stock": "inventory:add-stock", "empty-places": "core-locations:empty-places" };
export function commandIdOf(offered: string): string {
  return ONCE_CALLED[offered] ?? offered;
}

export async function offerOf(claims: readonly ComputedCommand[], ask: CommandAsk): Promise<CodePlan | null> {
  const found: Array<{ command: ComputedCommand; plan: ComputedPlan }> = [];
  for (const command of claims) {
    const plan = await command.plan(ask).catch(() => null);
    // No plan means nothing to do: "delete duplicates" in a workspace with
    // none is not an offer, it is an answer, and the rules give it.
    if (plan?.operations.length) found.push({ command, plan });
  }
  const only = found[0];
  if (!only) return null;
  return found.length === 1 ? planned(only.command, only.plan) : choice(found);
}

function planned(command: ComputedCommand, plan: ComputedPlan): CodePlan {
  return {
    id: `computed:${command.id}`,
    template: command.template,
    operations: plan.operations,
    summary: plan.summary,
    ...(plan.lines?.length ? { lines: plan.lines } : {}),
    ...(plan.note ? { note: plan.note } : {}),
    ...(plan.hint ? { hint: plan.hint } : {}),
    ...(plan.leftHeading ? { leftHeading: plan.leftHeading } : {}),
    ...(plan.also?.length ? { also: plan.also } : {}),
    ...(plan.to ? { to: plan.to } : {}),
    // One per destination, with a count of its operations rather than
    // the operations themselves: the run re-computes and names one by key.
    ...(plan.sections?.length ? { sections: plan.sections.map((s) => ({ key: s.key, heading: s.heading, lines: s.lines, operations: s.operations.length, ...(s.note ? { note: s.note } : {}) })) } : {}),
  };
}

function choice(found: ReadonlyArray<{ command: ComputedCommand; plan: ComputedPlan }>): CodePlan {
  return {
    id: `computed:${CHOICE}`,
    template: "choose one",
    operations: found.flatMap((f) => f.plan.operations),
    summary: `That could mean ${countOf(found.length, "thing")}. Choose one`,
    pick_one: true,
    sections: found.map(({ command, plan }) => ({
      key: command.id,
      heading: plan.summary,
      lines: plan.sections?.length ? plan.sections.flatMap((s) => s.lines) : (plan.lines ?? []).map((title, i) => ({ id: `${command.id}#${i}`, title })),
      operations: plan.operations.length,
      ...(plan.note ? { note: plan.note } : {}),
    })),
  };
}
