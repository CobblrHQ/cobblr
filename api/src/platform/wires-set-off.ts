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
import { DELETE_NAMES_ITS_INSTANCE, lifecycleOf, type LifecycleTrigger } from "./wire-lifecycle.js";
import { wireIsForRecord } from "./wire-record-home.js";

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
  target: unknown;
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

/** More records than this in one ask are not looked up one by one: every
 *  collection's automation counts then, which costs a press. */
const PLACED_AT_MOST = 50;

/** Whether an automation on a collection is for any of the changed records.
 *  A collection's kind says so itself, and a new record of a module's own kind
 *  lands in no collection; a record named by its module's kind may be in one,
 *  and one nobody named may be in any. */
async function isForOne(orgId: string, wireKind: string, kind: string, inCollection: boolean, change: RecordChange, ids: readonly string[]): Promise<boolean> {
  if (inCollection || change === "create") return wireKind === kind;
  if (!ids.length || ids.length > PLACED_AT_MOST) return true;
  return (await Promise.all(ids.map((id) => wireIsForRecord(orgId, wireKind, id)))).some(Boolean);
}

/** Whether an automation on a collection runs whichever collection the record
 *  was in, as the engine has it (wires.ts): it acts on no record, or the event
 *  is a deletion that does not say where the record was. */
function runsForAny(w: Pick<WireRow, "target" | "trigger_type">, change: RecordChange, base: string): boolean {
  return w.target === "none" || (change === "delete" && w.trigger_type === "event" && !DELETE_NAMES_ITS_INSTANCE.has(base));
}

/** The automations that are on, wait for this change, and need a say. `kind`
 *  null: a new thing whose list is not decided yet, so every list counts,
 *  and nothing that is no list does (a print's own steps).
 *  `names`: the fields an update changes, when that is all it does.
 *  `ids`: the records that change, so a collection's automation is named only
 *  for its own records, the way it runs. */
export async function wiresToSayFirst(orgId: string, kind: string | null, change: RecordChange, names: readonly string[] = [], ids: readonly string[] = []): Promise<SetOffWire[]> {
  const rows: WireRow[] = await meta
    .selectFrom("entity_action_bindings as b")
    .innerJoin("entity_actions as a", "a.id", "b.action_id")
    .select(["b.id", "b.source_kind", "b.trigger_type", "b.trigger_event", "b.action_id", "b.target", "a.label", "a.undoable", "a.effect", "a.internal", "a.wire_only"])
    .where("b.org_id", "=", orgId)
    .where("b.enabled", "=", true)
    .orderBy("b.id")
    .execute();
  const due = rows.filter(needsASay);
  if (!due.length) return [];
  const words = change === "update" && kind && names.length ? onlyWords(names, (await listKindsForOrg(orgId)).find((k) => k.id === kind)?.fields ?? []) : false;
  const asked = kind === null ? null : await resolveKind(orgId, kind);
  const isFor = new Map<string, boolean>();
  const out: SetOffWire[] = [];
  for (const w of due) {
    const its = await resolveKind(orgId, w.source_kind);
    const module = its.base.split(":")[0]!;
    if (!waitsFor(w, change, words, module)) continue;
    if (!asked && !keepsLists(module)) continue;
    if (asked && kind) {
      if (its.base !== asked.base) continue;
      // One on a collection never runs for a record that is not in it.
      if (its.instance && !runsForAny(w, change, its.base)) {
        let is = isFor.get(w.source_kind);
        if (is === undefined) {
          is = await isForOne(orgId, w.source_kind, kind, asked.instance !== null, change, ids);
          isFor.set(w.source_kind, is);
        }
        if (!is) continue;
      }
    }
    out.push({ wire_id: w.id, action_id: w.action_id, label: w.label ?? w.action_id });
  }
  return out;
}
