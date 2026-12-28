// What a hold, an inspection or a report is about: any record, by its base kind
// (a spool in a named collection is an inventory part to every other module).

import { ActionRefusal, platform, type ActionInvokeContext } from "@cobblr/platform-contract";

export const PART = "inventory:part";
export const BUILD = "builds:build";

export interface Subject {
  kind: string;
  id: string;
  title: string;
  fields: Record<string, unknown>;
}

export async function readSubject(orgId: string, kind: string, id: string): Promise<Subject> {
  const found = await platform().entities.lookup(orgId, kind, id).catch(() => null);
  if (!found) throw new ActionRefusal("That record is not here any more.");
  return { kind: await platform().entities.baseKindOf(orgId, kind), id, title: found.title, fields: (found.fields ?? {}) as Record<string, unknown> };
}

/** Whether it is counted stock, so a count or a lot of it can be held. */
export const isStock = (s: Pick<Subject, "kind">): boolean => s.kind === PART;

export const text = (v: unknown, max = 2_000): string | null => (typeof v === "string" && v.trim() ? v.trim().slice(0, max) : null);

/** A positive count from an argument, undefined when none was given. */
export function count(v: unknown, what: string): number | null {
  if (v === undefined || v === null || v === "") return null;
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) throw new ActionRefusal(`${what} has to be more than zero.`);
  return n;
}

/** Run another module's action for this person. Its refusal is ours, in its own words. */
export async function askModule(orgId: string, userId: string | null, actionId: string, entity: { kind: string; id: string }, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const event: ActionInvokeContext["event"] = { name: null, payload: {}, actor: { user_id: userId, display_name: null, auth_method: "session" }, timestamp: new Date().toISOString(), trigger_type: "user-invoked" };
  const out = (await platform().actions.invoke(actionId, { orgId, userId, entity, event, args })) as Record<string, unknown> | null;
  if (out?.ok !== true) throw new ActionRefusal(typeof out?.error === "string" ? out.error : "That could not be done, so nothing was decided.");
  return out;
}
