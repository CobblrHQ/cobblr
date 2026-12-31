import { mayCorrectMove } from "./assistant-correction.js";
import { personSettingAction } from "@cobblr/platform-contract/person-settings";
// Would this action run for this person? The one answer every door gives
// (#7922): the invoke route asks it before it runs anything, and the actions
// list (a record's bar, Cobb, MCP's list_actions) offers only what it allows.
//
// The gates lived inline in the invoke route, so the list offered whatever a
// kind's modules registered and the door refused it after the tap: a member
// offered Lend on an asset was refused "needs permission to lend it out"
// though they may lend it through assets' own Lend (#7897), and an assistant
// listed actions its connection could never run. Asked here, once, the offer
// and the door cannot disagree. The guard drives both for every role
// (api/tests/an-action-offered-is-an-action-allowed.test.ts).

import { ACCOUNT_ACTION_REFUSAL } from "../auth/person-only.js";
import { serviceMovesAMachine } from "@cobblr/platform-contract/service-consent";
import { effectNeedsAPerson } from "@cobblr/platform-contract/action-consent";
import { humanOnlyRefusal } from "@cobblr/platform-contract/human-only";
import { planRefusal } from "@cobblr/platform-contract/plan-door";
import { platform } from "@cobblr/platform-contract";
import { roleRefusal, roleSatisfies } from "@cobblr/platform-contract/org-roles";
import { effectiveCapabilities } from "../auth/effective-capabilities.js";
import { appTokenInvokeRefusal } from "../auth/middleware.js";
import { accessMessage } from "../auth/token-access.js";
import { actionRefusal, actionSafety } from "./ai-action-door.js";
import { START_SWITCH_WHERE } from "@cobblr/platform-contract/assistant-start";
import { ownerHasOpenedIt, startSwitchHint } from "./assistant-start.js";
import { actionChangesWorkspace, actionGateOf, kindActionsOfFace } from "./action-gates.js";
import { isRequester } from "./actions.js";
import { listEntries } from "../modules/registry.js";
import { UNDO_ONLY_NEEDS_ITS_UNDO, undoOnlyVerdict } from "./undo-only.js";
import { platformActionMinRole, platformActionStandsFor } from "./platform-actions.js";

/** Who is asking, and through what. */
export interface InvokeAsker {
  orgId: string;
  userId: string;
  role: string;
  /** The assistant door this session is (an MCP token, a connector). */
  aiDoor?: string | null;
  /** The API token behind this request, if one is: which connection's switch
   *  the door reads for an action the owner may open. */
  apiTokenId?: string | null;
  /** A managed app's token: what it may edit. */
  appScope?: string | null;
  appEditKinds?: readonly string[];
  /** A personal token that may change only records. */
  tokenAccess?: string | null;
  /** A token is asking, not the person's own sign-in. */
  byToken?: boolean;
  /** The one workspace this token is held to, if it is. */
  tokenOrgId?: string | null;
  /** The door this request arrived through (assistant, mcp, ...). */
  via?: string | null;
  /** A wall screen paired to one app is asking. It has its own door
   *  (screen-press.ts), and this one lets it do nothing. */
  screen?: boolean;
  /** Asked for as one line of a plan (plan-door.ts). */
  forPlan?: boolean;
  /** This request's answers, asked once: a list asks of every action, and
   *  each asked the same capabilities and kinds again until a member's list
   *  took a minute (main red 2026-10-24, set 14). */
  memo?: Map<string, Promise<unknown>>;
}

/** One answer per request for one question. */
function once<T>(asker: InvokeAsker, key: string, ask: () => Promise<T>): Promise<T> {
  asker.memo ??= new Map();
  let p = asker.memo.get(key) as Promise<T> | undefined;
  if (!p) {
    p = ask();
    asker.memo.set(key, p);
  }
  return p;
}

/** What the action would run on. */
export interface InvokeTarget {
  entityKind?: string | null;
  entityId?: string | null;
  args?: Record<string, unknown> | null;
}

/** A refusal, as the door answers it. */
export interface InvokeRefusal {
  status: number;
  body: { error: Record<string, unknown> };
}

/** What an app is told when it asks to start, pause or stop a machine. */
export const MACHINE_FROM_AN_APP = "An app can show the machines but cannot start, pause or stop one. Run it from the workspace itself.";

const refuse = (status: number, error: Record<string, unknown>): InvokeRefusal => ({ status, body: { error } });

/** Whether an assistant is the one asking: an MCP or connector session, or
 *  a request that came through the in-app chat or MCP. */
export function askedByAnAssistant(asker: InvokeAsker): boolean {
  return !!asker.aiDoor || asker.via === "assistant" || asker.via === "mcp";
}

/** The door's half: what this connection may never run, whoever is on it. */
export async function doorRefusal(asker: InvokeAsker, actionId: string, target: InvokeTarget, opts: { ownUndo?: boolean } = {}): Promise<InvokeRefusal | null> {
  if (asker.screen) return refuse(403, { code: "app_screen_looks_only", message: "A paired screen only presses what its owner allowed on it." });
  if (personSettingAction(actionId) && (asker.byToken || asker.appScope || asker.via || askedByAnAssistant(asker))) return refuse(403, { code: "needs_a_person", message: "Only the owner runs this, signed in themselves. Ask for its public values with platform:request-setting-change and steps; the owner enters any private input on the card." });
  if (asker.role === "viewer") return refuse(403, { code: "viewer_read_only", message: "A viewer sees the shop and cannot run actions, including an old Undo." });
  const args = (target.args ?? null) as Record<string, unknown> | null;
  // A Tier-B app-scoped token may fire capability-gated MODULE actions but
  // never a kernel workspace-config one, and a kernel record verb only on a
  // kind its app declares it edits (#7408).
  if (asker.appScope) {
    const refusal = appTokenInvokeRefusal(actionId, args, [...(asker.appEditKinds ?? [])]);
    if (refusal) return refuse(403, { code: "app_token_out_of_scope", message: refusal });
    // An app reads the machines (the floor, a camera frame) and never runs one:
    // start, pause and stop wait for a decision on who may press them from an app.
    const safety = await once(asker, `safety:${actionId}`, () => actionSafety(actionId));
    if (safety?.effect && serviceMovesAMachine(safety.effect)) return refuse(403, { code: "app_token_out_of_scope", message: MACHINE_FROM_AN_APP });
  }
  // A personal token that may change only records never changes the workspace (#7138, #7343, #7356).
  if (asker.tokenAccess === "change" && actionChangesWorkspace(actionId)) return refuse(403, { code: "token_access", message: accessMessage("change") });
  // A token held to one workspace never reaches past it: this ends the person's tokens everywhere.
  if (asker.tokenOrgId && actionId === "platform:end-my-api-tokens") return refuse(403, { code: "token_workspace_only", message: "This token reaches one workspace, and ending a person's API tokens reaches all of them. Use your account or a token with no workspace." });
  // Tokens are an account's: only the person's own sign-in ends them.
  if (asker.byToken && actionId === "platform:end-my-api-tokens") return refuse(403, { code: "needs_your_sign_in", message: ACCOUNT_ACTION_REFUSAL });
  // What only a person does is refused to every assistant door, confirmed or not.
  if (askedByAnAssistant(asker)) {
    const human = humanOnlyRefusal(actionId, args);
    if (human) return refuse(403, { code: "human_only", message: human });
  }
  // One yes for many changes never starts a machine, spends or sends: asked of
  // every request a plan makes, whoever agreed to it and whatever is switched on.
  if (asker.forPlan) {
    const refused = planRefusal(await once(asker, `safety:${actionId}`, () => actionSafety(actionId)));
    if (refused) return refuse(403, { code: "not_in_a_plan", message: refused });
  }
  // An assistant with no way to show a person a confirmation never runs an action that needs one.
  // An undo the platform issued this session is admitted past "cannot be
  // undone" (it IS the undo), never past an effect that always needs a person.
  if (asker.aiDoor) {
    const safety = await once(asker, `safety:${actionId}`, () => actionSafety(actionId));
    const correction = actionId === "platform:move-records" && !effectNeedsAPerson(safety?.effect) && await mayCorrectMove(asker, args);
    const refused = correction ? null : opts.ownUndo && !effectNeedsAPerson(safety?.effect) ? null : actionRefusal(safety);
    // The one opening: an action whose manifest says the owner may let a
    // connection start it, for a connection the owner switched on. Anything
    // else that needs a person stays refused, with the switch on or off. The
    // call still has to carry the owner's words (platform.ts, the claim).
    const opened = !!refused && !!safety && !opts.ownUndo && (await ownerHasOpenedIt(asker, { effect: safety.effect, ownerMayAllow: safety.ownerMayAllow }));
    if (refused && !opened) {
      // The refusal ends by sending the owner to the switch list; say so only
      // when that list has a row for this credential.
      const message = safety?.ownerMayAllow ? refused.replace(START_SWITCH_WHERE, await startSwitchHint(asker)) : refused;
      return refuse(403, { code: "needs_a_person", message });
    }
  }
  const undoOnly = undoOnlyRefusal(actionId, !!opts.ownUndo, asker);
  if (undoOnly) return undoOnly;
  return null;
}

export function isUndoOnly(actionId: string): boolean {
  return listEntries().some((e) => ((e.manifest.exposes?.actions ?? []) as Array<{ id: string; internal?: boolean }>).some((a) => a.id === actionId && a.internal === true));
}

function undoOnlyRefusal(actionId: string, ownUndo: boolean, asker: InvokeAsker): InvokeRefusal | null {
  const verdict = undoOnlyVerdict({ undoOnly: isUndoOnly(actionId), ownUndo, enforce: UNDO_ONLY_NEEDS_ITS_UNDO });
  if (verdict === "run") return null;
  if (verdict === "log") {
    console.warn(`[undo-door] ${actionId} pressed without its issued Undo (via ${asker.via ?? "app"}${asker.aiDoor ? ", assistant" : ""}); let through until the refusal ships (#4115)`);
    return null;
  }
  return refuse(403, {
    code: "undo_without_its_run",
    message: "This only takes back another change, and it runs from that change's Undo. Press Undo where the change was made.",
  });
}

/** May this person run it, by role, grant, or the record's own module? A
 *  generic action that stands for a kind's own (the record's Lend for
 *  assets' Lend it out) runs for whoever may run that kind's own: the same
 *  act on the same record never needs two permissions (#7897). */
async function holdsIt(asker: InvokeAsker, actionId: string, target: InvokeTarget, listing = false): Promise<boolean> {
  // A list asks of every action, and each refusal was two reads of the meta
  // database: a member's list was hundreds of round trips, seconds on a quiet
  // box. Everything this person holds is read once, and every action answered
  // from it; the door asks the one question it has.
  const has = async (id: string) => {
    if (!listing) return once(asker, `cap:${id}`, () => platform().auth.userHasCapability({ orgId: asker.orgId, userId: asker.userId, role: asker.role, actionId: id }));
    const held = await once(asker, "held", () => effectiveCapabilities(asker.orgId, asker.userId, asker.role));
    return held.all || held.caps.has(id);
  };
  if (await has(actionId)) return true;
  const face = platformActionStandsFor(actionId);
  const kind = target.entityKind ?? (typeof target.args?.entity_kind === "string" ? target.args.entity_kind : null);
  if (!face) return false;
  // A list of every action names no record: offered where any kind's own runs.
  if (!kind) {
    if (!listing) return false;
    for (const id of kindActionsOfFace(face, null)) if (await has(id)) return true;
    return false;
  }
  const base = await once(asker, `kind:${kind}`, () => platform().entities.resolveKind(asker.orgId, kind).then((r) => r?.base ?? null).catch(() => null));
  for (const id of kindActionsOfFace(face, base ? [kind, base] : [kind])) if (await has(id)) return true;
  return false;
}

/** The person's half: requester, capability, the action's role floor. */
export async function permissionRefusal(
  asker: InvokeAsker,
  actionId: string,
  target: InvokeTarget,
  opts: { ownUndo?: boolean; listing?: boolean } = {},
): Promise<InvokeRefusal | null> {
  if (asker.role === "viewer") return refuse(403, { code: "viewer_read_only", message: "A viewer cannot change the shop." });
  const gate = actionGateOf(actionId);
  // An undo the platform handed this person is theirs to run (#5193); what a
  // person started is theirs to answer (#5192). A list cannot tell who started
  // a record it has not opened, so it offers a requester's action.
  const asRequester =
    !!opts.ownUndo ||
    (gate.runBy === "requester" &&
      (opts.listing ||
        (await isRequester(actionId, asker.userId, {
          orgId: asker.orgId,
          args: target.args ?? {},
          ...(target.entityKind && target.entityId ? { entity: { kind: target.entityKind, id: target.entityId } } : {}),
        }))));
  if (!asRequester && !(await holdsIt(asker, actionId, target, opts.listing))) {
    // A list only leaves it out: what to ask for, and of whom, is said at the
    // door when someone presses it, not worked out for every action listed.
    if (opts.listing) return refuse(403, { code: "missing_capability", details: { action_id: actionId, your_role: asker.role } });
    const blocked = await platform().auth.describeBlockedCapability({ orgId: asker.orgId, userId: asker.userId, role: asker.role, actionId });
    return refuse(403, { code: "missing_capability", message: blocked.sentence, details: { action_id: actionId, your_role: asker.role }, blocked });
  }
  // A kernel action's role floor, parity with its REST twin (M-ACTION-PARITY).
  const minRole = platformActionMinRole(actionId);
  if (minRole && !roleSatisfies(asker.role, [minRole])) {
    return refuse(403, {
      code: "forbidden",
      message: roleRefusal([minRole]),
      details: { action_id: actionId, required_role: minRole, your_role: asker.role },
    });
  }
  return null;
}

/** Would it run for them, as far as who may run it goes? */
export async function mayInvoke(asker: InvokeAsker, actionId: string, target: InvokeTarget, opts: { listing?: boolean } = {}): Promise<InvokeRefusal | null> {
  return (await doorRefusal(asker, actionId, target)) ?? (await permissionRefusal(asker, actionId, target, opts));
}
