// Everything assistants are waiting on for one person, in one list, and the
// batch answer to it (the approvals page).
//
// Two kinds wait here: a setting an assistant asked to change, and a print it
// was refused starting. "Approve all" is the owner approving each one in turn:
// every one re-checks its own gate (the person's own session, their role, its
// own time limit and the printer as it is now), one failing never stops the
// rest, and each result is reported. It only ever touches what is waiting,
// unexpired and this person's in this workspace.

import { isAPersonsOwnAnswer } from "@cobblr/platform-contract/person-door";
import type { SettingStepView } from "@cobblr/platform-contract/person-settings";
import type { PinnedStep } from "./person-setting-steps.js";
import { ASSISTANT_SETTINGS, isAssistantSettingId } from "@cobblr/platform-contract/assistant-settings";
import { bedRequestAsks } from "@cobblr/platform-contract/assistant-start";
import { meta } from "../db/meta.js";
import { declineStartRequest, startStartRequest, type StartRequestDeps, realDeps } from "./assistant-start-requests.js";
import { approveSettingRequest, declineSettingRequest, realSettingDeps, settingNeedsProof, type SettingDeps } from "./assistant-setting-requests.js";
import { currentActor } from "../lib/request-context.js";
import { handoffProofRefusal, type Proof } from "./secret-handoff.js";
import type { RequestKind } from "./assistant-request-notices.js";

export interface ApprovalItem {
  kind: RequestKind;
  id: string;
  /** Requests raised together share one. */
  group_id: string | null;
  assistant: string;
  /** What is asked, in a sentence. */
  title: string;
  words: string | null;
  asked_at: string;
  expires_at: string;
  note: string | null;
  /** A print held only for the bed: approving all never presses it, because the press is the person's word that the bed is clear. */
  bed?: true;
  /** Approving it wants the owner's password, or a sign-in in the last ten minutes. */
  needs_proof?: true;
  steps?: SettingStepView[];
}

/** What waits for this person, oldest first. A request whose time is up is not listed. */
export async function listApprovals(orgId: string, userId: string, now: Date = new Date()): Promise<ApprovalItem[]> {
  const starts = await meta
    .selectFrom("assistant_start_requests")
    .selectAll()
    .where("org_id", "=", orgId).where("user_id", "=", userId).where("status", "=", "waiting").where("expires_at", ">", now)
    .orderBy("created_at", "asc").limit(50)
    .execute();
  const settings = await meta
    .selectFrom("assistant_setting_requests")
    .selectAll()
    .where("org_id", "=", orgId).where("user_id", "=", userId).where("status", "=", "waiting").where("expires_at", ">", now)
    .orderBy("created_at", "asc").limit(50)
    .execute();
  const iso = (d: Date) => new Date(d).toISOString();
  const items: ApprovalItem[] = [
    ...settings.map((r): ApprovalItem => ({
      kind: "setting",
      id: r.id,
      group_id: r.group_id,
      assistant: r.connection_name,
      title: r.setting === "action-sequence" ? `${r.connection_name} asks for these steps in order.` : isAssistantSettingId(r.setting) ? ASSISTANT_SETTINGS[r.setting].asks(r.connection_name, r.args) : `${r.connection_name} asks to change ${r.setting}.`,
      words: r.words,
      asked_at: iso(r.created_at),
      expires_at: iso(r.expires_at),
      note: null,
      ...(settingNeedsProof(r.setting) ? { needs_proof: true as const } : {}),
      ...(r.setting === "action-sequence" ? { steps: ((r.args as { steps?: PinnedStep[] } | null)?.steps ?? []).map((s) => s.view) } : {}),
    })),
    ...starts.map((r): ApprovalItem => ({
      kind: "start",
      id: r.id,
      group_id: null,
      assistant: r.connection_name,
      title: r.kind === "bed" ? bedRequestAsks(r.printer, r.file) : `${r.connection_name} asked to start ${r.file} on ${r.printer}.`,
      ...(r.kind === "bed" ? { bed: true as const } : {}),
      words: r.words,
      asked_at: iso(r.created_at),
      expires_at: iso(r.expires_at),
      note: r.outcome && r.outcome.startsWith("not sent:") ? r.outcome : null,
    })),
  ];
  return items.sort((a, b) => a.asked_at.localeCompare(b.asked_at));
}

export interface AnswerResult {
  kind: RequestKind;
  id: string;
  ok: boolean;
  message: string;
}

export interface ApprovalDeps {
  start: StartRequestDeps;
  setting: SettingDeps;
  person: () => Promise<boolean>;
}

export const realApprovalDeps: ApprovalDeps = { start: realDeps, setting: realSettingDeps, person: () => isAPersonsOwnAnswer({}) };

/** What stands between this person and approving these, when one of them needs
 *  their own proof: null when none does, or they have given it. */
export async function proofForApprovals(
  orgId: string,
  userId: string,
  which: Array<{ kind: RequestKind; id: string }> | null,
  given: Proof,
): Promise<{ code: string; message: string } | null> {
  const named = which && new Set(which.map((w) => `${w.kind}:${w.id}`));
  const needs = (await listApprovals(orgId, userId)).some((w) => w.needs_proof && (!named || named.has(`${w.kind}:${w.id}`)));
  return needs ? handoffProofRefusal(userId, { signedInAt: currentActor()?.signedInAt ?? null, ...given }, new Date()) : null;
}

/** Answer several at once, one after another, as the person. `which` null means
 *  everything now waiting; otherwise only those named, and only if they still
 *  wait for THIS person in THIS workspace (an id from elsewhere is "not waiting"). */
export async function answerApprovals(
  orgId: string,
  userId: string,
  decision: "approve" | "decline",
  which: Array<{ kind: RequestKind; id: string }> | null,
  deps: ApprovalDeps = realApprovalDeps,
  proof: Proof = {},
): Promise<AnswerResult[]> {
  const waiting = await listApprovals(orgId, userId, deps.setting.now());
  const mayAnswer = new Set(waiting.map((w) => `${w.kind}:${w.id}`));
  // "Approve all" leaves a bed question alone: its press is the person's word that the bed is clear, given on its own card.
  const targets = which === null ? waiting.filter((w) => !(decision === "approve" && w.bed)).map((w) => ({ kind: w.kind, id: w.id })) : which;
  const results: AnswerResult[] = [];
  const seen = new Set<string>();
  for (const t of targets) {
    const key = `${t.kind}:${t.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (!mayAnswer.has(key)) {
      results.push({ kind: t.kind, id: t.id, ok: false, message: "That is not waiting for you any more." });
      continue;
    }
    try {
      const done =
        t.kind === "setting"
          ? decision === "approve" ? await approveSettingRequest(t.id, orgId, userId, deps.setting, proof) : await declineSettingRequest(t.id, orgId, userId, deps.setting)
          : decision === "approve" ? await startStartRequest(t.id, userId, deps.start) : await declineStartRequest(t.id, userId, deps.start);
      results.push({ kind: t.kind, id: t.id, ok: done.ok, message: done.message });
    } catch (err) {
      results.push({ kind: t.kind, id: t.id, ok: false, message: (err as Error).message });
    }
  }
  return results;
}
