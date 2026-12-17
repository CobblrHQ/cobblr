// A field other things find the record by is locked until a person unlocks it.
//
// The server says which fields of a kind are identity fields
// (@cobblr/platform-contract/identity-fields). A page draws such a field read-only
// with an Edit control; saving the unlocked field asks first, showing old to new
// and naming what holds the record by the old value ("P1P 2's Bambu link uses
// this serial"). The assistant and the API are not blocked: their answer says it
// instead (api/src/platform/identity-changes-http.ts).
import { useCallback, useEffect, useState } from "react";
import { useOptionalPlatformWeb } from "./context";
import { useConfirm } from "./ConfirmContext";

const cache = new Map<string, { at: number; fields: Promise<string[]> }>();

/** For a test: forget what kinds were asked. */
export function forgetIdentityFields(): void {
  cache.clear();
}

export interface IdentityRef {
  /** The record's kind: a collection's own kind is fine, the server finds the base. */
  kind: string;
  recordId: string;
  field: string;
}

export interface IdentityGuard {
  /** The field is read-only until unlocked. */
  locked: boolean;
  /** The server has not said yet whether this is an identity field: held read-only meanwhile, so a field is never open for a moment and locked after. */
  pending: boolean;
  unlock: () => void;
  lock: () => void;
  /** Ask before a change is written: true when the person said go ahead. */
  confirmChange: (label: string, from: string, to: string) => Promise<boolean>;
}

/** The sentence a confirm shows: old to new, then each thing that uses the old value. */
export function identityConfirmMessage(label: string, from: string, to: string, uses: readonly string[]): string {
  const shown = (v: string) => (v === "" ? "(empty)" : `"${v}"`);
  const lines = [`${label}: ${shown(from)} \u2192 ${shown(to)}`];
  for (const u of uses) lines.push(`${u}. It will stop matching.`);
  if (!uses.length) lines.push("Other things find this record by it.");
  return lines.join("\n");
}

/** Null for a field that is not an identity field (or a surface with no host to ask). */
export function useIdentityGuard(ref: IdentityRef | undefined, opts: { holdWhileAsking?: boolean } = {}): IdentityGuard | null {
  const host = useOptionalPlatformWeb();
  const confirm = useConfirm();
  const [open, setOpen] = useState(false);
  const slug = host?.orgSlug;
  const ask = host?.api.identityFields;
  const [fields, setFields] = useState<string[] | null | "loading">(ask && ref ? "loading" : null);
  const kind = ref?.kind;
  useEffect(() => {
    if (!ask || !slug || !kind) return;
    let live = true;
    // Asked once per kind and kept for a few minutes: a page of fields asks one question.
    const key = `${slug}|${kind}`;
    const hit = cache.get(key);
    const answer = hit && Date.now() - hit.at < 5 * 60_000 ? hit.fields : (cache.set(key, { at: Date.now(), fields: ask(slug, kind).then((r) => (Array.isArray(r?.fields) ? r.fields : [])) }), cache.get(key)!.fields);
    answer.then((f) => live && setFields(f), () => { cache.delete(key); if (live) setFields(null); });
    return () => { live = false; };
  }, [ask, slug, kind]);
  const unlock = useCallback(() => setOpen(true), []);
  const lock = useCallback(() => setOpen(false), []);
  const confirmChange = useCallback(
    async (label: string, from: string, to: string) => {
      let uses: string[] = [];
      try {
        if (host?.api.identityDependents && ref && from) uses = (await host.api.identityDependents(host.orgSlug, { kind: ref.kind, id: ref.recordId, field: ref.field, value: from })).links.map((l) => l.sentence);
      } catch {
        uses = [];
      }
      return confirm({ title: `Change ${label}?`, message: identityConfirmMessage(label, from, to, uses), confirmLabel: "Change it", destructive: uses.length > 0 });
    },
    [confirm, host, ref],
  );
  if (!ref || !host?.api.identityFields) return null;
  // Held read-only while the server has not answered only for a field its page already names as a candidate (a serial): a page that asks for every field must never hold an ordinary one back.
  if (fields === "loading") return !opts.holdWhileAsking ? null : { locked: true, pending: true, unlock, lock, confirmChange };
  if (!fields?.includes(ref.field)) return null;
  return { locked: !open, pending: false, unlock, lock, confirmChange };
}

/** The Edit control beside a locked field. */
export function UnlockButton({ label, onUnlock }: { label: string; onUnlock: () => void }) {
  return (
    <button type="button" data-testid="identity-unlock" aria-label={`Edit ${label}`} onClick={onUnlock} className="shrink-0 text-xs text-accent hover:underline">
      Edit
    </button>
  );
}

/** What is wrong with a record's identity, said on the record (a serial that no
 *  longer matches the printer it is linked to). Nothing when all is well. */
export function IdentityProblems({ kind, recordId, stamp }: { kind: string; recordId: string; stamp?: string | null }) {
  const host = useOptionalPlatformWeb();
  const [problems, setProblems] = useState<string[]>([]);
  const slug = host?.orgSlug;
  const ask = host?.api.identityProblems;
  useEffect(() => {
    if (!ask || !slug) return;
    let live = true;
    ask(slug, kind, recordId).then((r) => live && setProblems(Array.isArray(r?.problems) ? r.problems : []), () => live && setProblems([]));
    return () => { live = false; };
  }, [ask, slug, kind, recordId, stamp]);
  if (!problems.length) return null;
  return (
    <div role="alert" data-testid="identity-problems" className="rounded-md border border-ember-300 bg-ember-50 dark:border-ember-700 dark:bg-ember-950/30 p-3 text-sm text-ember-700 dark:text-ember-300">
      {problems.map((p) => (
        <p key={p}>{p}</p>
      ))}
    </div>
  );
}
