// A press on a wall screen (#10302): the one way code in an app's sandbox can
// reach a machine, and only where the owner ticked this action, for this
// machine, for this app on this screen.
//
// Nothing the app says is a yes. A press that is more than a stop needs a
// confirmation the server made: the Player asks for it, draws the server's
// words outside the sandbox, and sends the key back with the press. The key is
// bound to the action, the machine, the arguments and the app as it stands,
// works once and for a minute and a half. The machine's own checks then decide
// as they do for anyone.
//
// An assistant can neither tick any of this nor press through it.

import { randomBytes } from "node:crypto";
import { canonicalJson } from "@cobblr/platform-contract/service-consent";
import { SCREEN_CONFIRMATION_MS, screenMachines, type AppScreenGrant, type RequestScreen, type ScreenActionChoice, type ScreenConfirmation, type ScreenMachine, type ScreenPress, type ScreenPressTarget } from "@cobblr/platform-contract/app-screen";
import { meta } from "../db/meta.js";
import { actionSafety, type ActionSafety } from "./ai-action-door.js";
import { moduleEnabledForOrg } from "./entities.js";
import { sha } from "./screen-pairing.js";

export interface PressRefusal {
  status: number;
  code: string;
  message: string;
}

const refuse = (code: string, message: string, status = 403): { refusal: PressRefusal } => ({ refusal: { status, code, message } });

export interface JudgedPress {
  actionId: string;
  label: string;
  entity: ScreenPressTarget["entity"];
  press: ScreenPress;
  /** False only for what brings a machine toward stopped: waiting is the
   *  greater risk there. */
  asks: boolean;
}

/** An action that only ever stops takes one tap. Anything else, declared or
 *  not, asks: a bed marked clear lets the next print start. */
const asksFirst = (safety: ActionSafety): boolean => safety.effect !== "stops";

/** May this screen press this, before any confirmation? */
export async function judgePress(p: { orgId: string; screen: RequestScreen; byAssistant: boolean; actionId: string; target: ScreenPressTarget }): Promise<JudgedPress | { refusal: PressRefusal }> {
  if (p.byAssistant) return refuse("needs_a_person", "Only someone standing at the screen presses this.");
  const ticked = p.screen.grant.actions.find((a) => a.action_id === p.actionId);
  if (!ticked) return refuse("app_screen_looks_only", "This screen may not do that. The workspace's owner can allow it under Configuration, Devices, App screens.");
  if (p.screen.held) return refuse("app_screen_held", "The app changed since its owner allowed this. They can allow it again under Configuration, Devices, App screens.");
  const owner = screenMachines().find((m) => m.machines.actions.includes(p.actionId));
  const safety = owner && (await moduleEnabledForOrg(p.orgId, owner.module)) ? await actionSafety(p.actionId) : null;
  if (!owner || !safety) return refuse("app_screen_looks_only", "That cannot be pressed from a screen.");
  const press = await owner.machines.read(p.orgId, p.actionId, p.target);
  if ("refused" in press) return refuse("app_screen_no_machine", press.refused, 409);
  const machine = ticked.machines.find((m) => m.id === press.machine.id);
  if (!machine) return refuse("app_screen_other_machine", `This screen may not do that on ${press.machine.name || "that machine"}.`);
  return { actionId: p.actionId, label: safety.label ?? p.actionId, entity: p.target.entity, press: { ...press, machine: { id: machine.id, name: press.machine.name || machine.name } }, asks: asksFirst(safety) };
}

/** What a confirmation is good for: this press and no other. */
function boundTo(screen: RequestScreen, j: JudgedPress): string {
  return sha(canonicalJson({ v: 1, screen: screen.id, app: screen.signature, action: j.actionId, entity: j.entity, machine: j.press.machine.id, args: j.press.args }));
}

/** The Player is about to ask: the words to show, and the key that proves it. */
export async function makeConfirmation(screen: RequestScreen, j: JudgedPress): Promise<ScreenConfirmation> {
  await meta.deleteFrom("app_screen_confirmations").where("token_id", "=", screen.id).where("expires_at", "<", new Date()).execute();
  const key = randomBytes(24).toString("base64url");
  const expires = new Date(Date.now() + SCREEN_CONFIRMATION_MS);
  // check-then-insert: only expired rows are read, and the key is 24 random bytes, so two asks never meet.
  await meta.insertInto("app_screen_confirmations").values({ token_id: screen.id, key_hash: sha(key), bound_hash: boundTo(screen, j), expires_at: expires, used_at: null }).execute();
  return { key, action: j.label, machine: j.press.machine.name, says: j.press.says, expires_at: expires.toISOString() };
}

/** Spend the confirmation this press came with, in one statement, so two
 *  taps at once start one thing. Null when the press may go on. */
export async function spendConfirmation(screen: RequestScreen, j: JudgedPress, key: unknown): Promise<PressRefusal | null> {
  if (!j.asks) return null;
  if (typeof key !== "string" || !key) return refuse("app_screen_needs_confirmation", "The screen asks before this happens. Press it on the screen itself.").refusal;
  const spent = await meta
    .updateTable("app_screen_confirmations")
    .set({ used_at: new Date() })
    .where("token_id", "=", screen.id)
    .where("key_hash", "=", sha(key))
    .where("bound_hash", "=", boundTo(screen, j))
    .where("used_at", "is", null)
    .where("expires_at", ">", new Date())
    .returning("id")
    .executeTakeFirst();
  return spent ? null : refuse("app_screen_confirmation_spent", "That confirmation was already used, ran out, or was for something else. Press it again.", 409).refusal;
}

// ── What the owner may tick ────────────────────────────────────────────────

/** Every action and machine there is to tick, by the modules that own them. */
export async function screenChoices(orgId: string): Promise<ScreenActionChoice[]> {
  const out: ScreenActionChoice[] = [];
  for (const { module, machines } of screenMachines()) {
    if (!(await moduleEnabledForOrg(orgId, module))) continue;
    const list = await machines.list(orgId);
    for (const id of machines.actions) {
      const safety = await actionSafety(id);
      if (safety) out.push({ action_id: id, label: safety.label ?? id, stops: !asksFirst(safety), machines: list });
    }
  }
  return out;
}

/** The grant as the owner may give it: known actions only, each machine under
 *  the name it has now. A machine that did not answer keeps its old tick. */
export async function grantFrom(orgId: string, asked: AppScreenGrant, was: AppScreenGrant): Promise<{ grant: AppScreenGrant } | { refusal: PressRefusal }> {
  const choices = new Map((await screenChoices(orgId)).map((c) => [c.action_id, c]));
  const actions: AppScreenGrant["actions"] = [];
  for (const a of asked.actions) {
    const choice = choices.get(a.action_id);
    if (!choice) return refuse("app_screen_not_allowable", `${a.action_id} cannot be allowed on a screen.`, 400);
    const known = new Map<string, ScreenMachine>([...(was.actions.find((w) => w.action_id === a.action_id)?.machines ?? []), ...choice.machines].map((m) => [m.id, m]));
    const machines = [...new Set(a.machines.map((m) => m.id))].map((id) => known.get(id));
    if (machines.some((m) => !m)) return refuse("app_screen_no_machine", "One of those machines is not in this workspace.", 400);
    actions.push({ action_id: a.action_id, machines: machines as ScreenMachine[] });
  }
  return { grant: { actions, answer: asked.answer } };
}
