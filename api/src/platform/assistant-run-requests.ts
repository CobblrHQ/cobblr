// An assistant asks its person to run an action it may not run itself (#10228).
//
// The door refuses an assistant any action that needs a person to confirm it
// (may-invoke.ts, `needs_a_person`), or that changes the workspace when its
// token may change records only. With the person's own words in the call, that
// refusal now leaves them the exact action to approve: its name, the record and
// every value. Approving runs it once, as them, through the same route a press
// in the app takes, so their role, the module being on and the action's own
// checks are all asked again then. Every action is covered by being an action:
// nothing registers here. What is never asked for this way is listed below,
// each with its reason.

import { createHash } from "node:crypto";
import { apiFetch, selfOrigin } from "@cobblr/platform-contract/self-api";
import { mayBeApprovedLater } from "@cobblr/platform-contract/approved-later";
import { humanOnlyRefusal } from "@cobblr/platform-contract/human-only";
import { personSettingAction } from "@cobblr/platform-contract/person-settings";
import { serviceMovesAMachine } from "@cobblr/platform-contract/service-consent";
import { platform } from "@cobblr/platform-contract";
import { signSession } from "../auth/jwt.js";
import { meta } from "../db/meta.js";
import { actionGateOf } from "./action-gates.js";
import { planFor } from "./actions.js";
import { actionSafety } from "./ai-action-door.js";
import { isUndoOnly } from "./may-invoke.js";
import { stableJson } from "./services.js";

type Args = Record<string, unknown>;

/** The most an ask may hold: past it the person could not read what they approve. */
export const RUN_ASK_MAX = 3000;

/** Why this action is never left for its person to approve later, or null. */
export async function notAskable(actionId: string, args: Args | null): Promise<string | null> {
  const safety = await actionSafety(actionId);
  if (!safety) return `There is no action called ${actionId}.`;
  // A yes given now can be read an hour later, when the bed is no longer clear.
  // The few where that does no harm are written down with why (approved-later.ts).
  if (safety.effect && serviceMovesAMachine(safety.effect) && !mayBeApprovedLater(actionId)) return "It moves a machine, so a person starts it while they can see the machine.";
  // The way back for one run, and the buttons of one card: each has its own press.
  if (isUndoOnly(actionId)) return "It is only the Undo of another run.";
  if (actionGateOf(actionId).runBy === "requester") return "It answers a request, so only the person asked presses it.";
  return humanOnlyRefusal(actionId, args);
}

export interface RunDeps {
  /** The invoke route, as this person: `dry` asks every gate and runs nothing. */
  invoke: (orgId: string, userId: string, body: Args) => Promise<{ status: number; body: { result?: { ok?: unknown; error?: unknown; summary?: unknown; message?: unknown }; error?: { message?: string } } }>;
  record: (orgId: string, userId: string, kind: string, id: string) => Promise<{ title: string; fields: Args } | null>;
  /** What a machine action says it would do now, in lines a person reads (approved-later.ts). */
  plan?: (orgId: string, userId: string, call: Args) => Promise<{ lines: string[] } | { error: string } | null>;
}

const realRunDeps: RunDeps = {
  invoke: async (orgId, userId, body) => {
    const org = await meta.selectFrom("orgs").select("slug").where("id", "=", orgId).executeTakeFirstOrThrow();
    const r = await apiFetch(`${selfOrigin()}/api/v1/orgs/${org.slug}/actions/invoke`, {
      method: "POST",
      headers: { authorization: `Bearer ${await signSession(userId)}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return { status: r.status, body: (await r.json().catch(() => ({}))) as never };
  },
  record: async (orgId, userId, kind, id) => {
    const m = await meta.selectFrom("org_memberships").select("role").where("org_id", "=", orgId).where("user_id", "=", userId).executeTakeFirst();
    if (!m) return null;
    const rec = await platform().entities.lookup(orgId, kind, id, { userId, role: m.role });
    return rec ? { title: rec.title, fields: rec.fields as Args } : null;
  },
  plan: (orgId, userId, call) => planFor(String(call.action_id), {
    orgId, userId, args: (call.action_args ?? {}) as Args,
    ...(typeof call.entity_kind === "string" && typeof call.entity_id === "string" ? { scope: "entity" as const, entity: { kind: call.entity_kind, id: call.entity_id } } : { scope: "workspace" as const }),
    event: { name: null, payload: {}, actor: { user_id: userId, display_name: null, auth_method: "session" }, timestamp: new Date().toISOString(), trigger_type: "user-invoked" },
  }),
};

/** The lines a machine action's card shows, or why there is no card. */
async function planLines(orgId: string, userId: string, call: Args, deps: RunDeps): Promise<{ lines: string[] } | { error: string }> {
  const plan = deps.plan ? await deps.plan(orgId, userId, call) : null;
  if (plan && "error" in plan) return plan;
  return plan?.lines.length ? { lines: plan.lines } : { error: "It does not say what it would do, so it cannot be asked for." };
}

const isUuid = (v: unknown): v is string => typeof v === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);
const hash = (v: unknown): string => createHash("sha256").update(stableJson(v)).digest("hex").slice(0, 32);

/** Every value the call carries, named as the action names it. An id is shown
 *  by the name of what it is where the call says which kind it is of. */
async function valuesShown(orgId: string, userId: string, schema: Record<string, { label?: string; choices?: ReadonlyArray<{ value: string; label: string }> }>, args: Args, deps: RunDeps): Promise<string[]> {
  const said = [args.entity_kind, args.entityKind, args.kind].find((k): k is string => typeof k === "string" && k.includes(":"));
  const kinds = Object.values(args).some(isUuid) ? (await meta.selectFrom("entity_kinds").select("id").execute()).map((k) => k.id) : [];
  // "to_location_id" is of the kind that ends in ":location".
  const kindsOf = (key: string): string[] => [...(said ? [said] : []), ...kinds.filter((k) => key.toLowerCase().split("_").includes(k.split(":").pop()!.toLowerCase()))].slice(0, 4);
  const nameOf = async (key: string, id: string): Promise<string | null> => {
    for (const k of kindsOf(key)) {
      const rec = await deps.record(orgId, userId, k, id).catch(() => null);
      if (rec) return rec.title;
    }
    return null;
  };
  const out: string[] = [];
  for (const [key, value] of Object.entries(args)) {
    if (value === undefined || value === null || value === "") continue;
    const spec = schema[key];
    const named = isUuid(value) ? await nameOf(key, value) : null;
    const plain = typeof value === "string" ? value : JSON.stringify(value);
    const shown = named ?? spec?.choices?.find((c) => c.value === value)?.label ?? plain;
    out.push(`${spec?.label ?? key}: ${shown}`);
  }
  return out;
}

const failure = (r: Awaited<ReturnType<RunDeps["invoke"]>>): string | null =>
  r.status >= 400 ? (r.body.error?.message ?? `it was refused (${r.status})`) : r.body.result?.ok === false ? String(r.body.result.error ?? r.body.result.message ?? "it did not go through") : null;

const callOf = (a: Args) => ({ actionId: a.action_id, args: a.action_args ?? {}, ...(a.entity_kind && a.entity_id ? { entityKind: a.entity_kind, entityId: a.entity_id } : {}) });

export async function prepareRun(orgId: string, userId: string, given: Args, deps: RunDeps = realRunDeps): Promise<{ ok: true; args: Args; subject: string } | { ok: false; code: string; message: string }> {
  const refuse = (code: string, message: string) => ({ ok: false as const, code, message });
  const actionId = String(given.action_id ?? "");
  if (personSettingAction(actionId)) return refuse("owner_card_needed", "Ask for this with platform:request-setting-change and steps. Its private input and one-time answer belong only to the owner.");
  const actionArgs = given.action_args && typeof given.action_args === "object" && !Array.isArray(given.action_args) ? (given.action_args as Args) : {};
  const kind = typeof given.entity_kind === "string" ? given.entity_kind : "";
  const id = typeof given.entity_id === "string" ? given.entity_id : "";
  const never = await notAskable(actionId, actionArgs);
  if (never) return refuse("not_askable", never);
  if (stableJson(actionArgs).length > RUN_ASK_MAX) return refuse("too_long", "That is more than a person can read on one card. Ask for it in smaller steps, or have them do it in the app.");
  const call: Args = { action_id: actionId, action_args: actionArgs, ...(kind && id ? { entity_kind: kind, entity_id: id } : {}) };
  // Never ask for what they could not run: every gate answers now, as them.
  const no = failure(await deps.invoke(orgId, userId, { ...callOf(call), dry_run: true }));
  if (no) return refuse("would_not_run", no);
  const row = await meta.selectFrom("entity_actions").select(["label", "args_schema"]).where("id", "=", actionId).executeTakeFirstOrThrow();
  const rec = kind && id ? await deps.record(orgId, userId, kind, id) : null;
  if (kind && id && !rec) return refuse("no_record", "There is no such record for them to see.");
  const plan = mayBeApprovedLater(actionId) ? await planLines(orgId, userId, call, deps) : null;
  if (plan && "error" in plan) return refuse("would_not_run", plan.error);
  const shows = plan ? plan.lines : await valuesShown(orgId, userId, (row.args_schema ?? {}) as Record<string, { label?: string }>, actionArgs, deps);
  return {
    ok: true,
    args: { ...call, label: row.label, on: rec?.title ?? null, shows, ...(rec ? { seen: hash(rec) } : {}) },
    subject: `${actionId} ${id} ${hash(actionArgs)}`,
  };
}

export async function applyRun(orgId: string, userId: string, args: Args | null, deps: RunDeps = realRunDeps, ownInvoke?: RunDeps["invoke"]): Promise<{ ok: true; summary: string } | { ok: false; message: string }> {
  const a = args ?? {};
  const never = await notAskable(String(a.action_id ?? ""), (a.action_args ?? null) as Args | null);
  if (never) return { ok: false, message: never };
  if (typeof a.entity_kind === "string" && typeof a.entity_id === "string") {
    const rec = await deps.record(orgId, userId, a.entity_kind, a.entity_id);
    if (!rec || hash(rec) !== a.seen) return { ok: false, message: `${a.on ? `“${String(a.on)}”` : "The record"} changed since this was asked, so nothing was done. The assistant can ask again with it as it is now.` };
  }
  if (mayBeApprovedLater(String(a.action_id ?? ""))) {
    const plan = await planLines(orgId, userId, a, deps);
    if ("error" in plan) return { ok: false, message: `Not done: ${plan.error}` };
    if (stableJson(plan.lines) !== stableJson(a.shows)) return { ok: false, message: "What this would do has changed since it was asked, so nothing was done. The assistant can ask again with it as it is now." };
  }
  const ran = await (ownInvoke ?? deps.invoke)(orgId, userId, callOf(a));
  const no = failure(ran);
  if (no) return { ok: false, message: `Not done: ${no}` };
  const said = ran.body.result?.summary ?? ran.body.result?.message;
  return { ok: true, summary: typeof said === "string" && said.trim() && !said.trim().startsWith("{") ? said.trim().slice(0, 400) : `Done: ${String(a.label ?? a.action_id)}.` };
}

/** What a refused call ends with: how to have it asked, or why it never is. */
export const RUN_ASK_HOW =
  "To ask them for it, make the same call again with authorization { words: what they said, quoted, request_id: a fresh id }: they get a notification with exactly this action to approve, and it runs once if they do.";
