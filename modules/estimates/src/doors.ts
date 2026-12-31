// The other apps, asked through their actions and never their tables: Sales
// for the quote and the order, Builds for the routing a job runs on.

import { platform } from "@cobblr/platform-contract";
import { customerChoices } from "@cobblr/platform-contract/customer-choice";
import { Refusal } from "./refusal.js";

export interface Who { orgId: string; userId: string | null }
type Answer = { ok?: boolean; skipped?: boolean; error?: string; code?: string; module?: string } & Record<string, unknown>;

export async function ask(who: Who, action: string, args: Record<string, unknown>, entity?: { kind: string; id: string }): Promise<Answer> {
  const app = action.startsWith("sales:") ? "Sales" : "Builds";
  try {
    return ((await platform().actions.invoke(action, {
      ...who,
      scope: entity ? "entity" : "workspace",
      ...(entity ? { entity } : {}),
      args,
      event: { name: null, payload: {}, actor: { user_id: who.userId, display_name: null, auth_method: "session" as const }, timestamp: new Date().toISOString(), trigger_type: "user-invoked" as const },
    } as never)) ?? {}) as Answer;
  } catch (e) {
    // Only an action this server does not have throws before its handler runs.
    console.warn(`[estimates] ${action} did not answer`, e);
    return { ok: false, code: "unavailable", error: `${app} did not answer.` };
  }
}

/** The same ask, where a no is the end of it. */
export async function must(who: Who, action: string, args: Record<string, unknown>, entity?: { kind: string; id: string }): Promise<Answer> {
  const r = await ask(who, action, args, entity);
  if (r.ok) return r;
  throw new Refusal(r.code ?? "refused", r.error ?? "That could not be done.", 409, typeof r.module === "string" ? r.module : undefined, customerChoices(r) ?? undefined);
}
