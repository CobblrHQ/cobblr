// What the chat needs to know of a script's plan to draw it: whether it can
// still be agreed to, what is left of it, and what a line writes. The rules of
// the plan itself are the contract's (platform-contract script-plan.ts).

import { linesHeldBack, type LineOutcome, type ScriptPlan } from "@cobblr/platform-contract/script-plan";
import type { AiChatProposal } from "./api";
import type { ProposalValue } from "./proposal-values";

export function scriptPlanOf(p: AiChatProposal | undefined): ScriptPlan | null {
  return p?.kind === "plan" && p.from === "script" ? p : null;
}

/** A plan is agreed to within its day. The server refuses it after that too;
 *  the card says so before anyone presses. */
export function planExpired(plan: ScriptPlan, now = Date.now()): boolean {
  const until = Date.parse(plan.expires_at);
  return Number.isFinite(until) && until <= now;
}

/** How many of its lines would run with these left out. */
export function linesLeft(plan: ScriptPlan, leaveOut: readonly number[]): number {
  return plan.steps.length - linesHeldBack(plan.steps, new Set(leaveOut)).size;
}

export function toggled(leaveOut: readonly number[], line: number): number[] {
  return leaveOut.includes(line) ? leaveOut.filter((l) => l !== line) : [...leaveOut, line].sort((a, b) => a - b);
}

/** What the chat says under an agreed plan. The card already has each line and
 *  its own Undo, so this names the count only. It holds the changes, so "undo
 *  that" finds them, and offers one Undo for all where there is more than one. */
export function planSaid(message: string, lines: readonly LineOutcome[]): { content: string; resolved?: true; ledgerIds?: string[]; undoable?: boolean } {
  const done = lines.filter((l) => l.state === "done");
  const ids = done.flatMap((l) => (l.undoable && l.ledger_id ? [l.ledger_id] : []));
  return {
    content: done.length ? `✓ ${message}` : message,
    ...(ids.length ? { resolved: true as const, ledgerIds: ids, undoable: ids.length > 1 } : {}),
  };
}

/** What a line touches and writes, as its single card would show it. */
export function proposalDetail(p: Record<string, unknown> | null): { lines: string[]; values: ProposalValue[] } {
  if (!p) return { lines: [], values: [] };
  const plan = p.plan as { lines?: unknown } | undefined;
  const lines = p.kind === "action" ? plan?.lines : p.kind === "file" ? p.lines : undefined;
  return {
    lines: Array.isArray(lines) ? lines.map(String) : [],
    values: !plan && Array.isArray(p.values) ? (p.values as ProposalValue[]) : [],
  };
}

const inWords = (key: string) => key.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/[_-]+/g, " ").trim().toLowerCase();

/** Every single thing a line would send, one per row, in words: what the short
 *  list above it leaves out must still be readable before anyone agrees.
 *  `values` is that short list and `opened` is what the record held before. */
export function everyValue(p: Record<string, unknown> | null): ProposalValue[] {
  const rows: ProposalValue[] = [];
  const walk = (v: unknown, path: string[], field: string) => {
    if (v !== null && typeof v === "object") {
      const inner = Array.isArray(v) ? v.map((x, i) => [String(i + 1), x] as const) : Object.entries(v);
      if (inner.length) { for (const [k, x] of inner) walk(x, [...path, inWords(k)], `${field}.${k}`); return; }
    }
    const label = path.join(", ");
    const made = typeof v === "string" ? /^plan:(\d+)$/.exec(v) : null;
    const value = made ? `what line ${made[1]} makes` : v === null || v === "" || typeof v === "object" ? "empty" : v === true ? "yes" : v === false ? "no" : String(v);
    rows.push({ field, label: label.charAt(0).toUpperCase() + label.slice(1), value } as ProposalValue);
  };
  for (const [k, v] of Object.entries(p ?? {})) {
    if (k === "values" || k === "opened" || v === undefined) continue;
    const inside = (k === "fields" || k === "args") && v !== null && typeof v === "object" && Object.keys(v).length > 0;
    walk(v, inside ? [] : [inWords(k)], k);
  }
  return rows;
}
