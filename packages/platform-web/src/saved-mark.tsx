// A field that autosaved says so, where it is, and can be put back.
//
// A field saves the moment it is left, and a stray keystroke in one saved
// itself with no sign (2026-12-17: a machine's serial number, cut short). The
// app's one "Saved. Undo" toast is at the corner of the screen, away from the
// field being typed in, and gone in eight seconds. So each autosaved field
// also wears its own small mark beside it, until the person has had time to
// see it: the value is the record's, so the mark appears when the record
// answers with the value just written, never before and never on a refusal.
import { useCallback, useEffect, useRef, useState } from "react";
import { claimSavedEdit, offerSavedEdit, releaseSavedEdit, takeSavedEdit, type SavedEdit } from "./saved-edit-undo";
import { useLater } from "./use-later";

/** How long a write may take to come back as the record's value before it is not this field's. */
const WAIT_MS = 15_000;
/** How long the mark stays. */
const SHOWN_MS = 8_000;

const keyOf = (v: unknown) => {
  try {
    return JSON.stringify(v ?? null);
  } catch {
    return String(v);
  }
};

export interface SavedMarkState<V> {
  /** What the field held before the save that just landed, while its mark shows. */
  before: { value: V } | null;
  /** Call as the field writes. */
  /** `quiet`: a put-back, which claims the save but shows no mark of its own. */
  willSave: (quiet?: boolean) => void;
  /** Take the mark away (the person acted on it). */
  clear: () => void;
}

export function useSavedMark<V>(value: V): SavedMarkState<V> {
  const [before, setBefore] = useState<{ value: V } | null>(null);
  const pending = useRef<{ was: V; at: number; quiet?: boolean } | null>(null);
  const later = useLater();
  const claim = useRef({});
  // The save this field's mark speaks for, while the mark shows or the record has yet to answer.
  const held = useRef<SavedEdit | null>(null);
  const quiet = useRef(false);
  // One signal per save: while this field waits to show its mark, the corner
  // toast (SavedEditUndo) stays quiet (saved-edit-undo.ts). A field that goes
  // away before its mark has had its time hands the save to the toast: the
  // dialog closed, the person gone Home, and the way back must still be there.
  useEffect(() => () => {
    const edit = held.current ?? takeSavedEdit(claim.current);
    releaseSavedEdit(claim.current);
    if (edit && !quiet.current) offerSavedEdit(edit);
  }, []);
  const last = useRef({ key: keyOf(value), value });
  useEffect(() => {
    const key = keyOf(value);
    if (key === last.current.key) return;
    last.current = { key, value };
    const p = pending.current;
    if (p && Date.now() - p.at < WAIT_MS) {
      pending.current = null;
      const edit = takeSavedEdit(claim.current);
      held.current = p.quiet ? null : edit;
      setBefore(p.quiet ? null : { value: p.was });
    } else {
      setBefore(null);
    }
  }, [value]);
  useEffect(() => {
    if (!before) held.current = null;
    if (!before) return;
    const t = setTimeout(() => setBefore(null), SHOWN_MS);
    return () => clearTimeout(t);
  }, [before]);
  const willSave = useCallback((quiet_?: boolean) => {
    pending.current = { was: last.current.value, at: Date.now(), quiet: quiet_ };
    quiet.current = !!quiet_;
    held.current = null;
    claimSavedEdit(claim.current);
    // A save the record never answers with the value is not this field's: the toast speaks for it.
    later.after("claim", WAIT_MS, () => {
      const edit = takeSavedEdit(claim.current);
      if (edit && !quiet.current) offerSavedEdit(edit);
    });
  }, [later]);
  const clear = useCallback(() => setBefore(null), []);
  return { before, willSave, clear };
}

/** The mark itself, drawn under the field it belongs to. */
export function SavedMark<V>({ state, onUndo, label, inline }: { state: SavedMarkState<V>; onUndo: (before: V) => void; label?: string; inline?: boolean }) {
  if (!state.before) return null;
  const before = state.before.value;
  return (
    <span role="status" data-testid="field-saved" className={(inline ? "inline-flex shrink-0 items-center gap-1 whitespace-nowrap" : "mt-1 flex items-center gap-2") + " text-[11px] text-emerald-600 dark:text-emerald-400"}>
      <span aria-hidden="true">✓</span>
      <span>Saved</span>
      <button
        type="button"
        data-testid="field-saved-undo"
        aria-label={label ? `Undo the change to ${label}` : "Undo this change"}
        className="underline decoration-dotted hover:text-accent"
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => {
          state.clear();
          state.willSave(true);
          onUndo(before);
        }}
      >
        Undo
      </button>
    </span>
  );
}
