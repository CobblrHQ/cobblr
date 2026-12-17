// The one blur-to-commit field a record page edits its native columns with.
//
// The 2026-09-16 review started from a survey that found EditField written
// four times (assets, machines, purchases, records), each a copy with its
// own drift: one had lost `numeric`, one `type`, and every one carried
// `col-span-2` for its multiline case, a layout decision the field made for
// the grid around it. That is the shape #3059 was built to end: one field,
// here, and the packer (FieldPack) deciding the span from what the field
// needs (editFieldNeed below) rather than the field reaching into the grid.
//
// The value is the record's, the input holds a draft (useFieldDraft), and
// blur (or Enter, for one line) writes only when it changed; typing never
// writes. The draft follows the record while the field is untouched, so an
// action that moves the record shows here at once (#3615).
import { readTypedLink } from "@cobblr/platform-contract/typed-link";
import { useRef, useState, type ReactNode } from "react";
import { readLocaleNumber, writeLocaleNumber } from "@cobblr/platform-contract/locale-number";
import { typingLocale } from "./NumberField";
import { fieldNeed, type FieldNeed } from "./field-pack";
import { fieldPackControlClass, type FieldPackItem } from "./FieldPack";
import { movedUnderSentence, useFieldDraft } from "./use-field-draft";
import { MoneyInput } from "./MoneyInput";
import { useMoneyCurrency } from "./MoneyCurrency";
import { readMoney, storedCents, type MoneyStorage } from "@cobblr/platform-contract/money";
import { UsedValueInput } from "./UsedValueInput";
import { useLater } from "./use-later";
import { SavedMark, useSavedMark } from "./saved-mark";
import { UnlockButton, useIdentityGuard, type IdentityRef } from "./identity-lock";

/** The small mono caption every field in a pack wears over its control. */
export function FieldLabel({ children }: { children: ReactNode }) {
  return <span className="block text-[10px] uppercase tracking-widest text-faint dark:text-slate-500 mb-1">{children}</span>;
}

/** Said under a field whose record changed while the person typed (#9534). */
export function MovedUnderNote({ movedTo }: { movedTo: string | null }) {
  if (movedTo === null) return null;
  return (
    <span role="status" className="mt-1 block text-[11px] text-ember-600 dark:text-ember-400">
      {movedUnderSentence(movedTo)}
    </span>
  );
}

/** A caption over any control: for the pickers and selects a page renders
 *  itself (a vendor picker, a state dropdown), so they wear the same label as
 *  an EditField beside them. */
export function LabeledField({ label, children, as = "label" }: { label: ReactNode; children: ReactNode; as?: "label" | "div" }) {
  const Wrap = as;
  return (
    <Wrap className="block min-w-0">
      <FieldLabel>{label}</FieldLabel>
      {children}
    </Wrap>
  );
}

export interface EditFieldProps {
  label: ReactNode;
  /** The record's value. A number reaches a page as Postgres wrote it
   *  ("1.000" for a reorder point of 1); a numeric field shows the number. */
  value: string | number | null;
  onCommit: (v: string) => void;
  numeric?: boolean;
  fractionDigits?: number;
  multiline?: boolean;
  /** The input's type when it is not text or number: "date", "url". */
  type?: string;
  placeholder?: string;
  /** Extra classes on the control (a mono font for a code). */
  className?: string;
  /** The most characters the save takes (the route's own limit, from the
   *  contract): said as the text nears it, and text past it is kept here,
   *  never sent to a save that would refuse it (#4115). */
  maxLength?: number;
  /** The record and field this edits, so a field other things find the record
   *  by (a serial number) draws locked until unlocked and asks before it changes
   *  (identity-lock.tsx). Absent: an ordinary field. */
  identity?: IdentityRef;
}

/** What a field says as its text nears or passes its limit, or null well under it. */
export function lengthNote(length: number, max: number | undefined): { text: string; over: boolean } | null {
  if (max == null || length < Math.floor(max * 0.9)) return null;
  const n = (v: number) => v.toLocaleString();
  return length > max
    ? { text: `${n(length)} of ${n(max)} characters: take out ${n(length - max)} to save it.`, over: true }
    : { text: `${n(length)} of ${n(max)} characters.`, over: false };
}

/** The text an EditField shows for a value: "" for none, and a number
 *  without the zeros Postgres pads it with. */
export function editFieldText(value: string | number | null | undefined, numeric?: boolean, type?: string, fractionDigits = 3): string {
  // Blank stays blank: Number("") is 0, so an empty number field read as a 0
  // nobody entered (an order with no total said "Total cost 0").
  if (value == null || value === "") return "";
  // A date column arrives as a timestamp ("2026-09-20T00:00:00.000Z") and a
  // date input shows only "YYYY-MM-DD": handed the whole string it shows an
  // empty box, which reads as a date nobody set (an order's Ordered at did).
  if (type === "date" && typeof value === "string") {
    const day = value.match(/^\d{4}-\d{2}-\d{2}/)?.[0];
    if (day) return day;
  }
  if (numeric && Number.isFinite(Number(value))) return String(parseFloat(Number(value).toFixed(fractionDigits)));
  return String(value);
}

/** What a typed number will be kept as, said only when the text could be read another way. */
function SavesAs({ text }: { text: string }) {
  const said = readLocaleNumber(text, typingLocale());
  if (!said.ambiguous || said.value === null) return null;
  return <span className="block text-[11px] text-muted mt-0.5" role="status">Saves as {said.value.toLocaleString(typingLocale())}</span>;
}

export function EditField({ label, value, onCommit, numeric, fractionDigits, multiline, type, placeholder, className, maxLength, identity }: EditFieldProps) {
  const Cmp = multiline ? "textarea" : "input";
  const initial = editFieldText(value, numeric, type, fractionDigits);
  // A number is shown the way the person types one ("1,5" on a German phone).
  const shown = numeric && initial !== "" ? writeLocaleNumber(Number(initial), typingLocale()) : initial;
  const f = useFieldDraft(shown);
  const guard = useIdentityGuard(identity, { holdWhileAsking: true });
  const saved = useSavedMark(initial);
  const later = useLater();
  const asking = useRef(false);
  const input = useRef<HTMLInputElement | HTMLTextAreaElement>(null);
  // Escape leaves without writing; the blur it causes must not write the draft.
  const leaving = useRef(false);
  // A link field reads what was typed as a link (#4115): "supplier.example/x" saves as https://, another scheme or words are said, kept, and not sent.
  const [linkRefusal, setLinkRefusal] = useState<string | null>(null);
  const note = lengthNote(f.draft.length, maxLength);
  const locked = guard?.locked ?? false;
  return (
    <label className="block min-w-0">
      <FieldLabel>{label}</FieldLabel>
      <span className={locked ? "flex items-center gap-2" : "contents"}>
      <Cmp
        ref={input as never}
        aria-label={typeof label === "string" ? label : undefined}
        readOnly={locked || undefined}
        data-identity-locked={locked ? "" : undefined}
        // A number is typed as text on the decimal keypad and read the way
        // the person's locale writes it: an <input type="number"> dropped the
        // comma of a German "1,5" and kept 15 (#4115, locale-number.ts).
        type={multiline ? undefined : type ?? "text"}
        inputMode={numeric && !multiline ? "decimal" : undefined}
        data-number-input={numeric && !multiline ? "" : undefined}
        value={f.draft}
        onChange={(e) => f.setDraft(e.target.value)}
        placeholder={placeholder}
        onBlur={(e) => {
          if (leaving.current) {
            leaving.current = false;
            return;
          }
          let v = e.target.value;
          // A locked field is never written: whatever got into it is put back.
          if (guard?.locked) {
            f.reset();
            return;
          }
          // Past the limit the save would refuse it: the text stays here, said, until it fits.
          if (maxLength != null && v.length > maxLength) return;
          let typedAs = v;
          if (type === "url") {
            const link = readTypedLink(v);
            if (!link.ok) {
              setLinkRefusal(link.reason);
              return;
            }
            setLinkRefusal(null);
            v = link.url ?? "";
            typedAs = v;
            if (v !== e.target.value) f.setDraft(v);
          }
          if (numeric && v.trim() !== "") {
            const read = readLocaleNumber(v, typingLocale()).value;
            // Not a number: the record's value comes back, nothing is written.
            if (read === null) {
              f.reset();
              return;
            }
            // The record is written a plain "1.5"; the field keeps the person's "1,5".
            v = String(read);
            typedAs = writeLocaleNumber(read, typingLocale());
            f.setDraft(typedAs);
          }
          if (v !== initial && f.mayWrite()) {
            if (guard) {
              // Past the lock: the person is shown old to new, and what depends on the old, before it is written.
              if (asking.current) return;
              asking.current = true;
              void guard.confirmChange(String(label), initial, v).then((ok) => {
                asking.current = false;
                guard.lock();
                if (!ok) {
                  f.reset();
                  return;
                }
                saved.willSave();
                // WRITES-ON-PICK: mayWrite() was asked before the confirm; the person has just said go ahead
                f.committed(typedAs);
                onCommit(v);
              });
              return;
            }
            saved.willSave();
            // WRITES-ON-PICK: mayWrite() was asked in the condition above
            f.committed(typedAs);
            onCommit(v);
          } else guard?.lock();
        }}
        onKeyDown={(e) => {
          // Enter commits a line (blur does the write); Escape puts the
          // record's value back and leaves without writing.
          if (!multiline && e.key === "Enter") (e.target as HTMLInputElement).blur();
          if (e.key === "Escape") {
            leaving.current = true;
            f.reset();
            (e.target as HTMLInputElement).blur();
          }
        }}
        rows={multiline ? 3 : undefined}
        aria-invalid={linkRefusal || note?.over ? true : undefined}
        className={"input " + fieldPackControlClass + (className ? " " + className : "")}
      />
      {locked && guard && !guard.pending && <UnlockButton label={String(label)} onUnlock={() => { guard.unlock(); later.after("focus", 0, () => input.current?.focus()); }} />}
      </span>
      <SavedMark state={saved} label={String(label)} onUndo={(was) => onCommit(was)} />
      {linkRefusal && (
        <span role="alert" data-testid="link-refused" className="mt-1 block text-xs text-ember-600 dark:text-ember-400">
          {linkRefusal}
        </span>
      )}
      {note && (
        <span role={note.over ? "alert" : "status"} data-testid="length-note" className={"mt-1 block text-xs " + (note.over ? "text-ember-600 dark:text-ember-400" : "text-muted")}>
          {note.text}
        </span>
      )}
      {numeric && <SavesAs text={f.draft} />}
      <MovedUnderNote movedTo={f.movedTo} />
    </label>
  );
}

/** What an EditField needs of the row, from its props and never from what
 *  its label means: a paragraph wants the row, a date more than a number. */
export function editFieldNeed(key: string, p: { label: string; numeric?: boolean; multiline?: boolean; type?: string; valueLength?: number }): FieldNeed {
  const control = p.multiline ? "markdown" : p.type === "date" ? "date" : p.type === "url" ? "url" : p.numeric ? "number" : "text";
  return fieldNeed(key, { control, label: p.label, valueLength: p.multiline ? undefined : p.valueLength });
}

/** An EditField as a pack item: the need from its props (a long value wants
 *  the row, as on the scan form), the node the field itself. */
export function editFieldItem(key: string, p: EditFieldProps & { label: string }): FieldPackItem {
  return { need: editFieldNeed(key, { ...p, valueLength: editFieldText(p.value, p.numeric, p.type, p.fractionDigits).length }), node: <EditField {...p} /> };
}

/** A record's own text column offered from what the kind's records already
 *  hold (a brand, a manufacturer), as a pack item labelled like EditField. */
export function usedValueFieldItem(
  key: string,
  p: { label: string; kind: string; field: string; value: string | null; onCommit: (v: string | null) => void; placeholder?: string },
): FieldPackItem {
  return {
    need: fieldNeed(key, { control: "choice", label: p.label, valueLength: (p.value ?? "").length }),
    node: <UsedValueField {...p} />,
  };
}

/** The picker over a kind's used values, saying Saved with Undo like every autosaved field. */
function UsedValueField({ label, kind, field, value, onCommit, placeholder }: { label: string; kind: string; field: string; value: string | null; onCommit: (v: string | null) => void; placeholder?: string }) {
  const saved = useSavedMark(value ?? null);
  return (
    <div className="block min-w-0">
      <FieldLabel>{label}</FieldLabel>
      <UsedValueInput
        kind={kind}
        field={field}
        label={label}
        value={value}
        onCommit={(v) => {
          saved.willSave();
          onCommit(v);
        }}
        placeholder={placeholder}
        className={fieldPackControlClass}
      />
      <SavedMark state={saved} label={label} onUndo={(was) => onCommit(was)} />
    </div>
  );
}

export function EditSelect({ label, value, options, onCommit }: { label: ReactNode; value: string; options: readonly string[]; onCommit: (v: string) => void }) {
  const f = useFieldDraft(value);
  const saved = useSavedMark(value);
  return (
    <label className="block min-w-0">
      <FieldLabel>{label}</FieldLabel>
      <select
        value={f.draft}
        onChange={(e) => {
          // WRITES-ON-PICK: a select writes the choice the moment it is picked
          f.setDraft(e.target.value);
          f.committed(e.target.value);
          saved.willSave();
          onCommit(e.target.value);
        }}
        className={"input " + fieldPackControlClass}
      >
        {!options.includes(f.draft) && f.draft ? <option value={f.draft}>{f.draft}</option> : null}
        {options.map((o) => (
          <option key={o} value={o}>
            {o}
          </option>
        ))}
      </select>
      <SavedMark state={saved} label={String(label)} onUndo={(was) => {
        // WRITES-ON-PICK: putting back the choice just saved; there is no typing window
        f.setDraft(was);
        f.committed(was);
        onCommit(was);
      }} />
    </label>
  );
}

/** A record's money column as a pack item: the one MoneyInput, labelled like
 *  every EditField beside it. `storage` is how the column holds money ("cents"
 *  for purchase_price_cents, "amount" for a part's cost), so the form shows
 *  "4,300" for either and writes back the shape the column keeps. */
export function moneyFieldItem(
  key: string,
  p: { label: string; value: unknown; storage: MoneyStorage; currency?: string; onCurrencyChange?: (currency: string) => void; onCommit: (stored: number | null) => void; placeholder?: string },
): FieldPackItem {
  return { need: fieldNeed(key, { control: "money", label: p.label }), node: <MoneyField {...p} /> };
}

/** The amount as the column stores it, read the way MoneyInput reads it: a string, a number or a { amount, currency } object all become one number (cents for a cents column). */
const storedAmount = (value: unknown, storage: MoneyStorage): number | null => {
  if (storage === "cents") return storedCents(value, storage);
  return readMoney(value, storage)?.amount ?? null;
};

/** The money box and its currency, each saying Saved with Undo once the record holds what was written. */
function MoneyField({ label, value, storage, currency, onCurrencyChange, onCommit, placeholder }: { label: string; value: unknown; storage: MoneyStorage; currency?: string; onCurrencyChange?: (currency: string) => void; onCommit: (stored: number | null) => void; placeholder?: string }) {
  const main = useMoneyCurrency();
  const amount = useSavedMark(storedAmount(value, storage));
  // The currency the person saw in the picker, with MoneyInput's own fallback: so Undo puts back what they saw, not nothing.
  const unit = useSavedMark(currency || readMoney(value, storage, main)?.currency || main);
  return (
    <label className="block min-w-0">
      <FieldLabel>{label}</FieldLabel>
      <MoneyInput
        currency={currency}
        onCurrencyChange={
          onCurrencyChange &&
          ((c) => {
            unit.willSave();
            onCurrencyChange(c);
          })
        }
        value={value}
        storage={storage}
        onCommit={(v) => {
          amount.willSave();
          onCommit(v);
        }}
        placeholder={placeholder}
        ariaLabel={label}
        className={fieldPackControlClass}
      />
      <SavedMark state={amount} label={label} onUndo={(was) => onCommit(was)} />
      {onCurrencyChange && <SavedMark state={unit} label={`${label} currency`} onUndo={(was) => onCurrencyChange(was)} />}
    </label>
  );
}
