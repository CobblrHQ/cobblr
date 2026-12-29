import { createHash } from "node:crypto";
import { platform } from "@cobblr/platform-contract";
import { personSettingAction, REQUESTED_TOKEN_SOURCE, type RequestedTokenProvenance, type OwnerSettingResult, type SettingStepView } from "@cobblr/platform-contract/person-settings";
import type { UploadedFile } from "@cobblr/platform-contract/upload";
import { meta } from "../db/meta.js";
import { getTenantDb } from "../db/tenant.js";
import { getBackupDriver } from "./backup-destinations.js";
import { stableJson } from "./services.js";
import { prepareRun, applyRun, type RunDeps } from "./assistant-run-requests.js";
import { registeredTokenRecipient, requestedTokenTermsRefusal, makeTokenForRecipient, type TokenRecipient } from "./requested-api-token.js";

type Args = Record<string, unknown>;
export interface PinnedStep { action_id: string; action_args: Args; pin: string; view: SettingStepView; run?: Args; recipient?: TokenRecipient }
export interface OwnerSettingInput {
  credentials?: Record<string, Args>;
  archive?: UploadedFile;
  provenance?: RequestedTokenProvenance;
  now?: () => Date;
  /** Bound by the person's route to their actual sign-in. Never stored in an ask. */
  call: (method: string, path: string, body?: Args) => Promise<{ ok: boolean; body: Args }>;
}
type Failure = { ok: false; code: string; message: string };
const no = (code: string, message: string): Failure => ({ ok: false, code, message });
const hash = (v: unknown): string => createHash("sha256").update(stableJson(JSON.parse(JSON.stringify(v)))).digest("hex");
const uuid = (v: unknown): v is string => typeof v === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);

async function stateOf(orgId: string, userId: string, action: string, args: Args): Promise<{ state: unknown; values: string[] } | null> {
  if (action === "platform:revoke-api-token") {
    if (!uuid(args.token_id)) return null;
    const row = await meta.selectFrom("api_tokens").select(["id", "name", "org_id", "access", "scopes", "expires_at", "revoked_at"])
      .where("id", "=", args.token_id).where("user_id", "=", userId).where("org_id", "=", orgId).executeTakeFirst();
    return row && !row.revoked_at ? { state: row, values: [`Token: ${row.name}`, `Access: ${row.access}`, `Scopes: ${JSON.stringify(row.scopes)}`, "Also ends every token derived from this token."] } : null;
  }
  if (action === "platform:run-backup") {
    if (!uuid(args.destination_id)) return null;
    const row = await meta.selectFrom("backup_destinations").select(["id", "label", "driver", "config", "credentials_enc", "enabled", "schedule", "retention"])
      .where("id", "=", args.destination_id).where("org_id", "=", orgId).executeTakeFirst();
    const driver = row ? getBackupDriver(row.driver) : undefined;
    if (!row || !driver?.available()) return null;
    const publicFields = new Set(driver.configFields().filter((field) => !field.secret).map((field) => field.key));
    const shown = Object.fromEntries(Object.entries(row.config).filter(([key]) => publicFields.has(key)));
    return { state: row, values: [`Destination: ${row.label}`, `Driver: ${row.driver}`, `Settings: ${JSON.stringify(shown)}`, `Schedule: ${row.schedule}`, `Retention: keep ${row.retention} owned backups; a complete backup removes older owned copies`] };
  }
  if (action === "platform:replace-ai-key" || action === "platform:remove-ai-key") {
    if (!uuid(args.provider_row_id)) return null;
    const db = (await getTenantDb(orgId)).withTables<{ core_ai_providers: { id: string; label: string; provider_id: string; enabled: boolean; credentials_enc: string; updated_at: Date } }>();
    const row = await db.selectFrom("core_ai_providers").selectAll().where("id", "=", args.provider_row_id).executeTakeFirst();
    return row ? { state: row, values: [`Connection: ${row.label}`, `Provider: ${row.provider_id}`, `Enabled: ${row.enabled}`] } : null;
  }
  const org = await meta.selectFrom("orgs").select(["id", "name", "slug"]).where("id", "=", orgId).executeTakeFirst();
  if (org && action === "platform:make-api-token" && typeof args.recipient === "string") {
    const recipient = await registeredTokenRecipient(orgId, args.recipient);
    return recipient ? { state: { org, recipient }, values: [`Workspace: ${org.name} (${org.slug})`, `Encrypted to: ${recipient.name}`, `Recipient key: ${recipient.fingerprint}`] } : null;
  }
  return org ? { state: org, values: [`Workspace: ${org.name} (${org.slug})`] } : null;
}

export async function prepareSettingSteps(orgId: string, userId: string, given: unknown): Promise<{ ok: true; steps: PinnedStep[]; subject: string } | Failure> {
  if (!Array.isArray(given) || !given.length || given.length > 10) return no("steps_needed", "Give an ordered list of one to ten actions.");
  const steps: PinnedStep[] = [];
  for (const value of given) {
    if (!value || typeof value !== "object" || Array.isArray(value)) return no("invalid_step", "Each step names action_id and action_args.");
    const step = value as Args;
    if (Object.keys(step).some((k) => !["action_id", "action_args", "entity_kind", "entity_id"].includes(k))) return no("invalid_step", "Only public action arguments belong in an ask.");
    const id = typeof step.action_id === "string" ? step.action_id : "";
    const def = personSettingAction(id);
    if (!def) {
      const prepared = await prepareRun(orgId, userId, step);
      if (!prepared.ok) return prepared;
      steps.push({ action_id: id, action_args: (prepared.args.action_args ?? {}) as Args, pin: hash(prepared.args), run: prepared.args,
        view: { label: String(prepared.args.label), values: [...(prepared.args.on ? [`Record: ${String(prepared.args.on)}`] : []), ...prepared.args.shows as string[]] } });
      continue;
    }
    if (step.entity_kind !== undefined || step.entity_id !== undefined) return no("invalid_step", "A settings step has no record target. Put its public values in action_args.");
    if (!step.action_args || typeof step.action_args !== "object" || Array.isArray(step.action_args)) return no("invalid_args", "Give public action_args for each step.");
    const args = step.action_args as Args;
    if (Object.keys(args).some((k) => !Object.hasOwn(def.fields, k))) return no("owner_input_only", "Keys, passwords and other private input are entered only by the owner on the card. Unknown fields are refused.");
    for (const [key, field] of Object.entries(def.fields)) {
      if (field.required && (args[key] === undefined || args[key] === "")) return no("missing_value", `${field.label} is required.`);
      const v = args[key];
      if (v !== undefined && (field.type === "json" ? !v || typeof v !== "object" : typeof v !== (field.type === "text" ? "string" : field.type))) return no("invalid_value", `Check ${field.label}.`);
    }
    if (stableJson(args).length > 3000) return no("too_long", "Ask for fewer values on one card.");
    if (id === "platform:make-api-token") {
      const refused = requestedTokenTermsRefusal(args);
      if (refused) return no("invalid_token", refused);
      if (args.recipient !== undefined) {
        if (!(await registeredTokenRecipient(orgId, String(args.recipient)))) return no("unregistered_recipient", "Name a machine already registered for secret hand-offs, with the hand-off switched on.");
        if (typeof args.reason !== "string" || !args.reason.trim() || args.reason.length > 300) return no("reason_needed", "Say why the token is needed, in at most 300 characters. The owner sees it on the card.");
      }
    }
    if (id === "platform:restore-backup-to-new-workspace" && !/^[a-f0-9]{64}$/i.test(String(args.archive_sha256))) return no("invalid_backup", "Name the backup by its SHA-256 before asking. Restore always creates a new workspace.");
    if (id === "platform:add-ai-key" && !platform().ai.getProvider(String(args.provider_id))) return no("unknown_provider", "That AI provider is not available.");
    if (id === "platform:set-up-backup") {
      if (Array.isArray(args.config)) return no("invalid_config", "Give the driver's public settings as an object.");
      const driver = getBackupDriver(String(args.driver));
      if (!driver?.available()) return no("unknown_driver", "That backup driver is not available.");
      const fields = driver.configFields();
      if (Object.keys(args.config as Args).some((key) => !fields.some((f) => f.key === key && !f.secret))) return no("owner_input_only", "Only the driver's public settings belong in the ask. Enter credentials on the card.");
      if (!["off", "daily", "weekly"].includes(String(args.schedule)) || !Number.isInteger(args.retention) || Number(args.retention) < 1 || Number(args.retention) > 365) return no("invalid_schedule", "Check the schedule and retention (1 to 365).");
    }
    const current = await stateOf(orgId, userId, id, args);
    if (!current) return no("not_found", "That setting is no longer available to you in this workspace.");
    // In the action's own field order: the saved ask comes back with its keys in the database's order, and the pin covers these words.
    const values = [...current.values, ...Object.entries(def.fields).filter(([k]) => args[k] !== undefined).map(([k, field]) => `${field.label}: ${typeof args[k] === "string" ? args[k] : stableJson(args[k])}`)];
    if (id === "platform:make-api-token") values.push(`Reach: this workspace only; exact capability scopes: ${JSON.stringify(args.scopes ?? [])}; ${args.recipient ? "encrypted hand-off only; no token value is shown; uncollected tokens are revoked at the collection deadline" : "shown once to you alone"}`);
    let credentialFields: SettingStepView["credential_fields"];
    if (id === "platform:add-ai-key" || id === "platform:replace-ai-key") {
      const providerId = id === "platform:add-ai-key" ? args.provider_id : (current.state as Args).provider_id;
      const provider = platform().ai.getProvider(String(providerId));
      if (!provider) return no("unknown_provider", "That AI provider is no longer available.");
      credentialFields = Object.entries(provider.describeCredentials()).map(([key, field]) => ({ key, label: field.label, secret: field.secret, ...(field.choices ? { choices: field.choices } : {}) }));
    } else if (id === "platform:set-up-backup") {
      credentialFields = getBackupDriver(String(args.driver))!.configFields().filter((field) => field.secret).map((field) => ({ key: field.key, label: field.label, secret: true }));
      if (args.driver === "google_drive") credentialFields.push({ key: "refresh_token", label: "Drive refresh token", secret: true });
    }
    const view: SettingStepView = { label: def.label, values, ...(def.input ? { input: def.input } : {}), ...(credentialFields ? { credential_fields: credentialFields } : {}), ...(id === "platform:make-api-token" ? { token_delivery: args.recipient ? "recipient" as const : "owner" as const } : {}) };
    const recipient = id === "platform:make-api-token" && args.recipient ? (current.state as { recipient: TokenRecipient }).recipient : undefined;
    steps.push({ action_id: id, action_args: args, pin: hash({ args, state: current.state, view }), view, ...(recipient ? { recipient } : {}) });
  }
  if (stableJson(steps).length > 24000) return no("too_long", "That is too much to review on one card. Ask for fewer steps.");
  return { ok: true, steps, subject: hash(steps) };
}

/** All pins are checked before the first write, then each step checks again at its turn. */
export async function checkSettingSteps(orgId: string, userId: string, steps: PinnedStep[]): Promise<string | null> {
  for (const [index, step] of steps.entries()) {
    const prepared = await prepareSettingSteps(orgId, userId, [step.run ? { action_id: step.action_id, action_args: step.action_args, entity_kind: step.run.entity_kind, entity_id: step.run.entity_id } : { action_id: step.action_id, action_args: step.action_args }]);
    if (!prepared.ok || prepared.steps[0]?.pin !== step.pin) return `Step ${index + 1} changed or is no longer allowed. Nothing more ran. Ask again with its current values.`;
  }
  return null;
}

export function settingStepsInputNeeded(steps: PinnedStep[], input?: OwnerSettingInput): string | null {
  if (!input) return "Open this request on the Approvals page to answer it yourself.";
  for (const [index, step] of steps.entries()) {
    if (!personSettingAction(step.action_id)) continue;
    if (step.view.input === "credentials" && !input.credentials?.[String(index)]) return `Enter the credentials for step ${index + 1} on the card.`;
    if (step.view.input === "backup" && (!input.archive || input.archive.sha256.toLowerCase() !== String(step.action_args.archive_sha256).toLowerCase())) return `Choose the exact backup shown in step ${index + 1}. Its SHA-256 must match.`;
  }
  return null;
}

async function executePersonStep(orgId: string, userId: string, step: PinnedStep, index: number, input: OwnerSettingInput): Promise<{ ok: boolean; token?: string; handoff?: { id: string; recipient: string; collect_by: string } }> {
  const a = step.action_args;
  const org = await meta.selectFrom("orgs").select("slug").where("id", "=", orgId).executeTakeFirstOrThrow();
  const base = `/orgs/${encodeURIComponent(org.slug)}`;
  const credentials = input.credentials?.[String(index)] ?? {};
  let got: { ok: boolean; body: Args };
  switch (step.action_id) {
    case "platform:make-api-token":
      if (!input.provenance) return { ok: false };
      if (step.recipient) {
        const handoff = await makeTokenForRecipient(orgId, userId, { name: String(a.name), access: typeof a.access === "string" ? a.access : null, scopes: (a.scopes ?? []) as string[], expires_at: new Date(String(a.expires_at)), reason: String(a.reason) }, step.recipient, { ...input.provenance, reason: String(a.reason) }, input.now?.() ?? new Date());
        return handoff ? { ok: true, handoff } : { ok: false };
      }
      got = await input.call("POST", "/me/api-tokens", { name: a.name, ...(a.access ? { access: a.access } : {}), ...(a.scopes ? { scopes: a.scopes } : {}), expires_at: a.expires_at, workspace: orgId, source: REQUESTED_TOKEN_SOURCE, meta: { ...input.provenance, reason: typeof a.reason === "string" ? a.reason : null } });
      if (got.ok && typeof got.body.token !== "string") throw new Error("The token's one-time answer was not received.");
      return { ok: got.ok, ...(got.ok && typeof got.body.token === "string" ? { token: got.body.token } : {}) };
    case "platform:revoke-api-token": got = await input.call("DELETE", `/me/api-tokens/${encodeURIComponent(String(a.token_id))}`); break;
    case "platform:set-up-backup": got = await input.call("POST", `${base}/backup/destinations`, { ...a, credentials }); break;
    case "platform:run-backup": got = await input.call("POST", `${base}/backup/destinations/${encodeURIComponent(String(a.destination_id))}/run`); break;
    case "platform:add-ai-key": got = await input.call("POST", `${base}/modules/core-ai/providers`, { ...a, credentials }); break;
    case "platform:replace-ai-key": got = await input.call("PATCH", `${base}/modules/core-ai/providers/${encodeURIComponent(String(a.provider_row_id))}`, { credentials }); break;
    case "platform:remove-ai-key": got = await input.call("DELETE", `${base}/modules/core-ai/providers/${encodeURIComponent(String(a.provider_row_id))}`); break;
    case "platform:restore-backup-to-new-workspace": {
      const { restoreBackupToNewWorkspace } = await import("../routes/backup.js");
      await restoreBackupToNewWorkspace(userId, String(a.name), input.archive!, input.call);
      return { ok: true };
    }
    default: return { ok: false };
  }
  // A provider can repeat a credential in its answer; none of that answer leaves this scope.
  return { ok: got.ok && got.body.ok !== false };
}

export async function applySettingSteps(orgId: string, userId: string, steps: PinnedStep[], input?: OwnerSettingInput, progress?: (ran: number[]) => Promise<void>): Promise<{ ok: boolean; summary: string; owner_results: OwnerSettingResult[] }> {
  const ownerResults: OwnerSettingResult[] = [];
  const handoffs: string[] = [];
  const done: number[] = [];
  const result = (ok: boolean, message: string) => ({ ok, summary: `${done.length ? `Ran steps ${done.join(", ")}. ` : "No steps ran. "}${message}${handoffs.length ? ` ${handoffs.join(" ")}` : ""}`, owner_results: ownerResults });
  const changed = await checkSettingSteps(orgId, userId, steps);
  if (changed) return result(false, changed);
  const ownInvoke: RunDeps["invoke"] | undefined = input ? async (_orgId, _userId, body) => {
    const org = await meta.selectFrom("orgs").select("slug").where("id", "=", orgId).executeTakeFirstOrThrow();
    const got = await input.call("POST", `/orgs/${encodeURIComponent(org.slug)}/actions/invoke`, body);
    return { status: got.ok ? 200 : 403, body: got.body as Awaited<ReturnType<RunDeps["invoke"]>>["body"] };
  } : undefined;
  for (const [index, step] of steps.entries()) {
    const changedNow = await checkSettingSteps(orgId, userId, [step]);
    if (changedNow) return result(false, `Stopped before step ${index + 1}: its values changed. Ask again.`);
    try {
      const ran = step.run ? await applyRun(orgId, userId, step.run, undefined, ownInvoke) : input ? await executePersonStep(orgId, userId, step, index, input) : { ok: false };
      if (!ran.ok) return result(false, `Step ${index + 1} failed. Later steps did not run. Check that step in Configuration before asking again.`);
      done.push(index + 1);
      if ("token" in ran && typeof ran.token === "string") ownerResults.push({ step: index + 1, token: ran.token });
      if ("handoff" in ran && ran.handoff) handoffs.push(`Step ${index + 1}: encrypted token for ${ran.handoff.recipient}. Collect once with platform:collect-secret-handoff, request_id ${ran.handoff.id}, before ${ran.handoff.collect_by}.`);
      await progress?.([...done]);
    } catch {
      return result(false, `Step ${index + 1} did not finish. It may have changed something; check it in Configuration. Later steps did not run.`);
    }
  }
  return result(true, "All steps finished.");
}
