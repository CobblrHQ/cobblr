// Which automations a change would set off that a person should see first.
//
// A record's edit can be undone; what an automation does because of it may not
// be: a message sent, a machine started, an order placed. Asked before an
// assistant applies a change with nobody pressing (Changes: Auto), and for the
// words on the card a person confirms.
//
// It answers for the change, not for the record's values: a condition on the
// automation is not judged here, so it can name one that turns out not to run.
// That way round costs a press.

import { actionRunsUnconfirmed } from "@cobblr/platform-contract/action-consent";
import { meta } from "../db/meta.js";
import { keepsLists, listKindsForOrg, resolveKind } from "./entities.js";
import { lifecycleOf, type LifecycleTrigger } from "./wire-lifecycle.js";

export type RecordChange = "create" | "update" | "delete";
const TRIGGER: Record<RecordChange, LifecycleTrigger> = { create: "on-create", update: "on-update", delete: "on-delete" };

export interface SetOffWire {
  wire_id: string;
  action_id: string;
  /** What it does, in the automation's own words or its action's. */
  label: string;
}

interface WireRow {
  id: string;
  source_kind: string;
  trigger_type: string;
  trigger_event: string | null;
  action_id: string;
  label: string | null;
  undoable: boolean;
  effect: string | null;
  internal: boolean;
  wire_only: boolean;
}

/** Whether what it does is a person's to agree to: it reaches outside the
 *  workspace, or cannot be put back. The one rule an assistant's own actions
 *  are held to; an action that is only plumbing (`internal`, or one no person
 *  can press, `wire_only`) and says nothing of an effect is a module keeping
 *  its own records straight: every workspace is born with one on stock changes. */
export function needsASay(a: Pick<WireRow, "undoable" | "effect" | "internal" | "wire_only">): boolean {
  return !actionRunsUnconfirmed(a) && !((a.internal || a.wire_only) && a.effect === null);
}

/** Whether this change is a moment the automation waits for. An event that is
 *  no create, change or delete ("stock ran low") may follow either of the
 *  first two, unless the change is only `words`: a new name moves nothing.
 *  Only an event of the record's own `module` follows from its change: "a task
 *  is overdue" is the clock's, and every workspace is born with a message on it. */
export function waitsFor(w: Pick<WireRow, "trigger_type" | "trigger_event">, change: RecordChange, onlyWords: boolean, module: string): boolean {
  if (w.trigger_type === TRIGGER[change]) return true;
  if (w.trigger_type !== "event" || !w.trigger_event?.startsWith(`${module}.`)) return false;
  const life = lifecycleOf(w.trigger_event);
  if (life) return life.trigger === TRIGGER[change];
  return change !== "delete" && !onlyWords;
}

/** Whether every named field only names or pictures the record: its title,
 *  its image or a web address, by what the field declares. */
export function onlyWords(names: readonly string[], fields: ReadonlyArray<{ name: string; role?: string; type?: string }>): boolean {
  return (
    names.length > 0 &&
    names.every((n) => {
      const f = fields.find((x) => x.name === n);
      return !!f && (f.role === "title" || f.role === "subtitle" || f.role === "image" || f.type === "url");
    })
  );
}

/** The automations that are on, wait for this change, and need a say. `kind`
 *  null: a new thing whose list is not decided yet, so every list counts,
 *  and nothing that is no list does (a print's own steps).
 *  `names`: the fields an update changes, when that is all it does. */
export async function wiresToSayFirst(orgId: string, kind: string | null, change: RecordChange, names: readonly string[] = []): Promise<SetOffWire[]> {
  const rows: WireRow[] = await meta
    .selectFrom("entity_action_bindings as b")
    .innerJoin("entity_actions as a", "a.id", "b.action_id")
    .select(["b.id", "b.source_kind", "b.trigger_type", "b.trigger_event", "b.action_id", "a.label", "a.undoable", "a.effect", "a.internal", "a.wire_only"])
    .where("b.org_id", "=", orgId)
    .where("b.enabled", "=", true)
    .orderBy("b.id")
    .execute();
  const due = rows.filter(needsASay);
  if (!due.length) return [];
  const words = change === "update" && kind && names.length ? onlyWords(names, (await listKindsForOrg(orgId)).find((k) => k.id === kind)?.fields ?? []) : false;
  const asked = kind === null ? null : await resolveKind(orgId, kind);
  const out: SetOffWire[] = [];
  for (const w of due) {
    const its = await resolveKind(orgId, w.source_kind);
    const module = its.base.split(":")[0]!;
    if (!waitsFor(w, change, words, module)) continue;
    if (!asked && !keepsLists(module)) continue;
    if (asked) {
      // One on another collection of the same kind never runs for this one.
      if (its.base !== asked.base || (its.instance && asked.instance && w.source_kind !== kind)) continue;
    }
    out.push({ wire_id: w.id, action_id: w.action_id, label: w.label ?? w.action_id });
  }
  return out;
}
