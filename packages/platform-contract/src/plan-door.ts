// What may never be a line of a plan (a script's changes, agreed all at once).
//
// A plan is one yes for many changes. That is right for changes a person can
// put back, and wrong for the ones they cannot: starting, moving or stopping a
// machine, spending, sending something out. Those stay one action, confirmed
// by itself. The answer is given by the server, on every request made for a
// plan: while it is checked and again while it is applied, at every door,
// whatever the owner has switched on.
//
// The mark is a request header, and like the script's own (ai-door.ts) it is
// safe as one only because it can only take power away.

import { actionRunsUnconfirmed, effectNeedsAPerson, type ActionConsent } from "@cobblr/platform-contract/action-consent";

/** The header every request made for a plan carries. */
export const PLAN_HEADER = "x-cobblr-plan";

export function planHeaders(): Record<string, string> {
  return { [PLAN_HEADER]: "1" };
}

/** Any value at all says it: a misspelt mark is still a plan's. */
export function isPlanRequest(value: string | string[] | undefined): boolean {
  return value !== undefined;
}

const DOES: Record<string, string> = {
  physical: "starts or moves a machine",
  stops: "stops a machine",
  signal: "makes a machine or a device do something",
  spends: "spends money",
};

/** Why this action is never a line of a plan, or null when it may be one.
 *  Only an action that can be put back, or one that changes nothing, may:
 *  sending mail is neither, and an action that does not say what it does is
 *  read as the worst it could be. */
export function planRefusal(action: (ActionConsent & { label?: string | null }) | null | undefined): string | null {
  const name = action?.label ? `"${action.label}"` : (action?.id ?? "That action");
  const effect = action?.effect ?? null;
  const single = "so it is never part of a plan. Ask for it by itself, as one action a person confirms.";
  if (effect !== null && (effect === "stops" || effect === "signal" || effectNeedsAPerson(effect))) {
    return `${name} ${DOES[effect] ?? "acts outside the workspace"}, ${single}`;
  }
  if (!actionRunsUnconfirmed(action)) return `${name} cannot be put back afterwards, ${single}`;
  return null;
}
