// What a script's call to a write tool becomes: a line of a plan. Nothing here
// can change a record, because nothing here can reach one: the call is written
// down, the script is told its number, and the door hands the lines to the
// server once the script has finished (script-plan.ts in the contract).

import { apiErrorMessage, type WorkspaceApi, type WorkspaceTool } from "@cobblr/workspace-tools";
import { plannedId, plannedLineOf, PLAN_LINES_MAX, type PlannedCall } from "@cobblr/platform-contract/script-plan";
import { oneLine } from "@cobblr/platform-contract/run-record";

/** What became of a script's lines, in the words the assistant reads. */
export interface KeptPlan {
  /** A plan was made of them (or, in a chat set to Auto, already applied). */
  ok: boolean;
  text: string;
}

/** Arguments that belong to one change a person speaks about, never to a plan:
 *  the owner's quoted words, and an Undo. */
const NOT_IN_A_PLAN = ["authorization", "undo_id"];

/** A write tool as a script is offered it. */
export function asPlanned(t: WorkspaceTool): WorkspaceTool {
  return t.mode === "write" ? { ...t, params: Object.fromEntries(Object.entries(t.params).filter(([k]) => !NOT_IN_A_PLAN.includes(k))) } : t;
}

export type PlannedReply = { ok: true; value: unknown; planned: true } | { ok: false; error: string };

const TOLD = { planned: true, changed: false };

/** One call, written down after the lines there are. */
export function writeDown(tool: string, args: Record<string, unknown>, heading: string | null, written: PlannedCall[]): PlannedReply {
  const rows = tool === "create_records" && Array.isArray(args.records) ? (args.records as Array<Record<string, unknown>>) : null;
  if (written.length + (rows?.length ?? 1) > PLAN_LINES_MAX) {
    return { ok: false, error: `A plan holds ${PLAN_LINES_MAX} changes at most, and this would be more. Make fewer in one script; the person can agree to one plan and then the next.` };
  }
  const first = written.length + 1;
  const under = heading === null ? null : oneLine(heading);
  if (rows) {
    // One line each, so each can be left out and each has its own Undo.
    rows.forEach((fields, i) => written.push({ line: first + i, tool: "create_record", args: { kind: args.kind, fields }, heading: under, batch: first }));
    return { ok: true, planned: true, value: { ...TOLD, records: rows.map((_, i) => ({ id: plannedId(first + i), line: first + i })) } };
  }
  written.push({ line: first, tool, args, heading: under });
  const makes = tool === "create_record" || tool === "add_thing";
  return { ok: true, planned: true, value: { ...TOLD, line: first, ...(makes ? { id: plannedId(first) } : {}) } };
}

/** Why a read cannot be asked about a record the plan has not made. */
export function readOfPlanned(args: Record<string, unknown>): string | null {
  for (const v of Object.values(args)) {
    const line = plannedLineOf(v);
    if (line !== null) return `Line ${line} of the plan has not been done, so there is nothing to read yet. A planned id works in a later change, not in a read.`;
  }
  return null;
}

const PLANS_PATH = "/modules/core-ai/plans";

/** The keeper both outside doors use: the workspace checks the lines, words
 *  them and keeps them for whoever this connection belongs to. */
export function planKeeper(api: WorkspaceApi): (calls: PlannedCall[]) => Promise<KeptPlan> {
  return async (calls) => {
    const res = await api.request("POST", PLANS_PATH, { lines: calls });
    if (res.status >= 400) return { ok: false, text: `No plan was made of the script's changes, and nothing was changed: ${apiErrorMessage(res, "the workspace refused it")}` };
    const body = res.body as { text?: unknown; plan_id?: unknown };
    return { ok: typeof body.plan_id === "string", text: String(body.text ?? "Nothing was changed.") };
  };
}

/** cobblr_apply_plan: agree to a kept plan, once. The workspace runs each line
 *  as this connection's own single change, and answers for each. */
export async function applyKeptPlan(api: WorkspaceApi, args: Record<string, unknown>): Promise<{ text: string; isError: boolean }> {
  const plan = String(args.plan ?? "").trim();
  if (!/^[0-9a-f-]{36}$/i.test(plan)) return { text: "That is not a plan's id. cobblr_run gives it with the plan.", isError: true };
  const leaveOut = Array.isArray(args.leave_out) ? args.leave_out : [];
  const res = await api.request("POST", `${PLANS_PATH}/${plan}/apply`, { leave_out: leaveOut });
  if (res.status >= 400) return { text: apiErrorMessage(res, "The plan was not applied."), isError: true };
  const body = res.body as { ok?: unknown; text?: unknown };
  return { text: String(body.text ?? "The plan was applied."), isError: body.ok === false };
}
