// A script's changes, made into a plan and applied when somebody agrees.
//
// Both halves are the same at every door. Building: each call the script made
// becomes a line in words, tried first where an action can be, refused where
// one yes for many changes is not enough. Applying: line by line through the
// ledger's own write, so each has the permissions, the record of what it
// changed and the Undo a single change has. A line that cannot go ahead stops
// the lines that need it and no others.
//
// Everything that reaches the workspace is handed in, so what a plan may and
// may not do is tested without one.

import { humanOnlyRefusal } from "@cobblr/platform-contract/human-only";
import { planRefusal } from "@cobblr/platform-contract/plan-door";
import { isActionStep, type ActionUndoStep } from "@cobblr/platform-contract/action-undo";
import type { ActionConsent } from "@cobblr/platform-contract/action-consent";
import { describeTool } from "@cobblr/platform-contract/tool-words";
import {
  linesHeldBack,
  PLAN_KEPT_HOURS,
  plannedLineOf,
  plannedLinesIn,
  scriptPlanTitle,
  withMadeIds,
  type LineOutcome,
  type PlanCheck,
  type PlanLine,
  type PlannedCall,
  type ScriptPlan,
} from "@cobblr/platform-contract/script-plan";
import type { ToolCall } from "../providers/tool-wire.js";
import type { WriteOutcome } from "./chat-ledger.js";
import { saidWithChanges } from "./what-changed.js";

/** The kind an inbox item is asked about under, which is no record kind. */
export const INBOX_ITEM = "inbox-item";

/** The calls whose line makes a record a later line can use. */
const MAKES = new Set(["create_record", "add_thing"]);

type Proposal = Record<string, unknown>;

export interface BuildDeps {
  /** The write tools that may be a line at all, by name. */
  tools: ReadonlySet<string>;
  /** The call in a person's words, and what would run. `waits`: it uses a
   *  record an earlier line makes, so nothing real can be asked about it. */
  propose(call: ToolCall, waits: boolean): Promise<{ summary: string; proposal: Proposal } | { error: string }>;
  /** What the registry says of an action, or null when it is not there. */
  action(id: string): Promise<(ActionConsent & { label?: string | null; has_plan?: boolean }) | null>;
  /** Try an action without running it: why it would be refused, or null. */
  tryAction(proposal: Proposal): Promise<string | null>;
  /** A fingerprint of a record as it stands, or null when it cannot be read. */
  stateOf(kind: string, id: string): Promise<string | null>;
}

/** The records a change would touch that it names itself. `main`: the one it
 *  runs on, which has to be there. */
export function recordsOf(p: Proposal): Array<{ kind: string; id: string; main: boolean }> {
  const str = (v: unknown): string => (typeof v === "string" ? v : "");
  if (p.kind === "file") return (Array.isArray(p.ids) ? p.ids : []).map((id) => ({ kind: INBOX_ITEM, id: str(id), main: true })).filter((r) => r.id);
  if (p.kind === "put_back") return str(p.id) ? [{ kind: INBOX_ITEM, id: str(p.id), main: true }] : [];
  const args = (p.args && typeof p.args === "object" ? p.args : {}) as Record<string, unknown>;
  if (p.kind === "change_scan") {
    const items = [args.id, ...(Array.isArray(args.ids) ? args.ids : [])].map(str).filter(Boolean).map((id) => ({ kind: INBOX_ITEM, id, main: true }));
    // Attaching writes on the record the item is more of, not only the item.
    return args.do === "attach" && str(args.kind) && str(args.entity_id) ? [...items, { kind: str(args.kind), id: str(args.entity_id), main: true }] : items;
  }
  const out = str(p.entity_kind) && str(p.entity_id) ? [{ kind: str(p.entity_kind), id: str(p.entity_id), main: true }] : [];
  // A workspace action names its records in its arguments ({entity_kind, ids}).
  if (p.kind === "action" && str(args.entity_kind)) {
    for (const key of ["id", "ids", "entity_id", "entity_ids", "record_id", "record_ids"]) {
      for (const id of [args[key]].flat()) if (str(id) && !out.some((r) => r.id === id)) out.push({ kind: str(args.entity_kind), id: str(id), main: false });
    }
  }
  const affected = (p.plan as { affected?: Array<{ kind: string; id: string }> } | undefined)?.affected ?? [];
  for (const r of affected) if (!out.some((x) => x.kind === r.kind && x.id === r.id)) out.push({ ...r, main: true });
  return out;
}

/** Whether a line can be put back, or null where only doing it will tell: some
 *  steps on an inbox item have no way back, and a thing left in the inbox is
 *  the person's to file or discard. */
function comesBack(p: Proposal): boolean | null {
  if (p.kind === "change_scan") return null;
  if (p.kind === "add") return (p.args as { file?: unknown } | undefined)?.file === true ? true : null;
  return true;
}

const NOT_TRIED: PlanCheck = { state: "not-checked", why: "only an action can be tried before it runs" };

async function lineFor(call: PlannedCall, before: readonly PlanLine[], deps: BuildDeps): Promise<PlanLine> {
  const head = { line: call.line, heading: call.heading, tool: call.tool };
  const refused = (why: string, summary?: string): PlanLine => ({
    ...head,
    summary: summary || describeTool(call.tool, call.args),
    proposal: null,
    undoable: null,
    check: { state: "refused", why: why.trim().replace(/\.$/, "") },
    needs: [],
  });
  if (call.tool === "undo_script_plan") return refused("Undo answers an existing plan and cannot be nested in a new plan");
  if (!deps.tools.has(call.tool)) return refused("this is not a change a plan can hold");
  if (call.args.authorization !== undefined || call.args.undo_id !== undefined) return refused("the owner's own words and an Undo belong to one change, not to a plan");
  const named = [...plannedLinesIn(call.args)];
  for (const n of named) {
    const made = before.find((l) => l.line === n);
    if (!made || !MAKES.has(made.tool)) return refused(`it uses plan:${n}, and no earlier line makes a record under that name`);
    if (made.check.state === "refused") return refused(`it needs line ${n}, which will not be done`);
  }
  const built = await deps.propose({ id: `line-${call.line}`, name: call.tool, args: call.args }, named.length > 0);
  if ("error" in built) return refused(built.error);
  const p = built.proposal;

  let check: PlanCheck = NOT_TRIED;
  if (p.kind === "action") {
    const id = String(p.action_id ?? "");
    const action = await deps.action(id);
    if (action?.has_plan && !p.plan) return refused("its changes need a preview before this action can be included", built.summary);
    const no = humanOnlyRefusal(id, (p.args as Record<string, unknown> | undefined) ?? null) ?? planRefusal(action ?? { id });
    if (no) return refused(no, built.summary);
    if (named.length) check = { state: "not-checked", why: `it uses what line ${named.join(" and ")} makes` };
    else {
      const why = await deps.tryAction(p);
      if (why) return refused(why, built.summary);
      check = { state: "checked" };
    }
  }

  const on: NonNullable<PlanLine["on"]> = [];
  const needs = new Set(named);
  for (const r of recordsOf(p)) {
    for (const l of before) if (l.on?.some((x) => x.id === r.id)) needs.add(l.line);
    const seen = plannedLineOf(r.id) === null ? await deps.stateOf(r.kind, r.id) : null;
    if (seen === null && plannedLineOf(r.id) === null) {
      if (r.main) return refused("what it would change could not be read", built.summary);
      continue;
    }
    on.push({ kind: r.kind, id: r.id, seen });
  }
  return {
    ...head,
    // A deleted record can be put back from here, so its line does not say
    // "(permanent)" beside an Undo.
    summary: built.summary.replace(/\s*\(permanent\)\s*$/i, ""),
    proposal: p,
    undoable: comesBack(p),
    check,
    needs: [...needs].sort((a, b) => a - b),
    ...(on.length ? { on } : {}),
  };
}

export async function buildScriptPlan(calls: readonly PlannedCall[], door: ScriptPlan["door"], deps: BuildDeps, now = Date.now()): Promise<ScriptPlan> {
  const build = async (): Promise<ScriptPlan> => {
    const steps: PlanLine[] = [];
    for (const call of calls) steps.push(await lineFor(call, steps, deps));
    return { kind: "plan", from: "script", door, title: scriptPlanTitle(steps), steps, expires_at: new Date(now + PLAN_KEPT_HOURS * 3_600_000).toISOString() };
  };
  return build();
}

export interface ApplyDeps {
  start?(line: PlanLine): Promise<boolean>;
  finish?(line: number, outcome: LineOutcome): Promise<void>;
  progress?(outcomes: LineOutcome[]): Promise<void>;
  checkAction?(proposal: Proposal): Promise<string | null>;
  /** One change, run as a single one is (chat-ledger performWrite). `opened`:
   *  what an update's fields held when it was agreed to. */
  run(proposal: Proposal, opened?: Record<string, unknown>, line?: number): Promise<WriteOutcome>;
  stateOf(kind: string, id: string): Promise<string | null>;
  /** What these fields hold now, or null when the record cannot be read. */
  valuesNow(kind: string, id: string, fields: readonly string[]): Promise<Record<string, unknown> | null>;
}

export async function applyScriptPlan(plan: ScriptPlan, leaveOut: ReadonlySet<number>, deps: ApplyDeps): Promise<LineOutcome[]> {
  const heldBack = linesHeldBack(plan.steps, leaveOut);
  const out: LineOutcome[] = [];
  const done = new Set<number>();
  /** The real id of each record a line made. */
  const made = new Map<number, string>();
  const changed = new Map<string, string | null>();
  const expected = new Map<string, Record<string, unknown>>();

  for (const step of plan.steps) {
    const before = out.length;
    let claimed = false;
    const say = (state: LineOutcome["state"], said: string, more: Partial<LineOutcome> = {}): void => {
      out.push({ line: step.line, heading: step.heading, summary: step.summary, state, said, ...more });
    };
    const execute = async () => {
      const held = heldBack.get(step.line);
      if (held !== undefined) {
        if (leaveOut.has(step.line)) say("left-out", "");
        else say("not-done", sentence(held));
        return;
      }
      const missing = step.needs.find((n) => !done.has(n));
      if (missing !== undefined) {
        say("not-done", `It needs line ${missing}, which was not done.`);
        return;
      }
      const noId = [...plannedLinesIn(step.proposal)].find((n) => !made.has(n));
      if (noId !== undefined || !step.proposal) {
        say("not-done", noId === undefined ? "There was nothing to run." : `Line ${noId} left no record to use: what it added is waiting in the scan inbox.`);
        return;
      }
      if (deps.start && !(claimed = await deps.start(step))) {
        say("not-done", "It is not known whether this was done. Review the saved results and the record; this line was not run again.");
        return;
      }
      const proposal = withMadeIds(step.proposal, made);
      const stale = await changedSince(withMadeIds(step, made), changed, deps) ?? (proposal.kind === "action" ? await deps.checkAction?.(proposal) : null);
      if (stale) {
        say("not-done", stale);
        return;
      }
      let opened = proposal.opened as Record<string, unknown> | undefined;
      if (proposal.kind === "update") {
        const id = String(proposal.entity_id ?? "");
        const key = `${proposal.entity_kind}:${id}`;
        if (changed.has(key)) {
          const prior = expected.get(key);
          const fields = Object.keys((proposal.fields as object | undefined) ?? {});
          if (!prior) {
            say("not-done", "Ask for a fresh plan for this record's next change.");
            return;
          }
          opened = Object.fromEntries(fields.map((name) => [name, prior[name]]));
        }
        if (!opened) {
          say("not-done", "Its current values could not be read, so it was left alone.");
          return;
        }
      }
      const r = await deps.run(proposal, opened, step.line);
      if (!r.ok) { say("not-done", sentence(r.message)); return; }
      if (r.waiting) {
        say("waiting", sentence(r.message));
        return;
      }
      done.add(step.line);
      if (r.entity?.id && MAKES.has(step.tool)) made.set(step.line, r.entity.id);
      const undo = undoCalls(proposal, r, opened);
      say("done", sentence(r.message.replace(/^[✓✗]\s*/, "")), {
        ...(r.ledger_id ? { ledger_id: r.ledger_id } : {}),
        ...(r.parts?.length ? { parts: r.parts } : {}),
        undoable: r.undoable === true,
        ...(r.entity?.id && r.entity.label ? { entity: r.entity } : {}),
        ...(r.touched?.length ? { touched: r.touched } : {}),
        ...(r.destination ? { destination: r.destination } : {}),
        ...(undo.length ? { undo } : {}),
      });
      const touched = [...recordsOf(proposal), ...(r.touched ?? []), ...(r.entity?.id ? [{ kind: r.entity.kind, id: r.entity.id }] : [])];
      for (const record of touched) {
        const key = `${record.kind}:${record.id}`;
        changed.set(key, await deps.stateOf(record.kind, record.id));
        const names = new Set(plan.steps.flatMap((later) => {
          const p = withMadeIds(later.proposal, made);
          return p?.kind === "update" && p.entity_kind === record.kind && p.entity_id === record.id ? Object.keys((p.fields as object | undefined) ?? {}) : [];
        }));
        const values = await deps.valuesNow(record.kind, record.id, [...names]);
        if (values) expected.set(key, values);
        else expected.delete(key);
      }
    };
    try {
      await execute();
    } catch (err) {
      const why = sentence(err instanceof Error ? err.message : String(err));
      if (out.length > before && out.at(-1)?.state === "done") out.at(-1)!.said += ` Its later verification failed. ${why}`;
      else say("not-done", `It is not known whether this was done. Review the record before deciding. ${why}`);
    }
    const result = out.at(-1)!;
    if (claimed) await deps.finish?.(step.line, result);
    await deps.progress?.([...out]);
  }
  return out;
}

/** Why this line's records are not the ones that were agreed to, or null. */
async function changedSince(step: PlanLine, changed: ReadonlyMap<string, string | null>, deps: ApplyDeps): Promise<string | null> {
  for (const r of step.on ?? []) {
    const key = `${r.kind}:${r.id}`;
    const expected = changed.has(key) ? changed.get(key) : r.seen;
    if (expected === null && !changed.has(key)) continue;
    const now = await deps.stateOf(r.kind, r.id);
    if (now === null) return saidWithChanges("What it would change is not there any more, or could not be read.", 0, { failed: true });
    if (now !== expected) return "It has been changed since this plan was made, so it was left as it is. Ask again to see it as it stands now.";
  }
  return null;
}

/** How an assistant takes a line back: the same tools, one call each. */
function undoCalls(p: Proposal, r: WriteOutcome, opened: Record<string, unknown> | undefined): NonNullable<LineOutcome["undo"]> {
  if ((p.kind === "create" || p.kind === "add") && r.entity?.id) return [{ tool: "delete_record", args: { kind: r.entity.kind, id: r.entity.id } }];
  if (p.kind === "update" && opened) return [{ tool: "update_record", args: { kind: p.entity_kind, id: p.entity_id, fields: opened } }];
  if (p.kind === "action") return (r.undo ?? []).map(undoCall);
  return [];
}

function undoCall(s: ActionUndoStep): { tool: string; args: Record<string, unknown> } {
  if (!isActionStep(s)) {
    return s.tool === "delete"
      ? { tool: "delete_record", args: { kind: s.entity_kind, id: s.entity_id } }
      : { tool: "update_record", args: { kind: s.entity_kind, id: s.entity_id, fields: s.fields ?? {} } };
  }
  return {
    tool: "invoke_action",
    args: { action_id: s.action_id, ...(s.entity_kind ? { entity_kind: s.entity_kind } : {}), ...(s.entity_id ? { entity_id: s.entity_id } : {}), args: s.args, ...(s.undo_id ? { undo_id: s.undo_id } : {}) },
  };
}

function sentence(text: string): string {
  const t = text.trim();
  if (!t) return "";
  const said = t[0]!.toUpperCase() + t.slice(1);
  return /[.!?]$/.test(said) ? said : `${said}.`;
}

/** Whether Auto may apply this plan with nobody pressing: every line is one
 *  Auto already applies on its own, and there are no more of them than one
 *  turn may make. Otherwise the whole plan is a card: a plan is agreed to as
 *  one, not half of it done before it is seen. */
export function autoMayApply(plan: ScriptPlan, calls: readonly PlannedCall[], opts: { room: number; appliesAlone(call: PlannedCall): boolean }): boolean {
  const writes = new Set(calls.map((c) => c.batch ?? c.line)).size;
  return writes <= opts.room && plan.steps.every((s) => s.check.state !== "refused") && calls.every(opts.appliesAlone);
}
