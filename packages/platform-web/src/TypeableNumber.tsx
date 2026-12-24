// The ONE typeable number every stepper shares (#4875): tap it and the phone
// opens its digit keypad (inputmode="numeric", enterkeyhint="done"), the whole
// value is selected, it commits on blur or Enter and Escape puts the old value
// back. What a commit MEANS (an absolute count, a change that skips zero) is
// the caller's: this only reads the number and hands it over.
//
// It never changes a number's size to make it fit (#6142): typing "-0.5" into
// a count used to strip the point and read -05, and "7.9" read 79. A field
// for a measured amount (`decimal`) reads one decimal point (or comma); a
// whole-number field keeps what was typed and REFUSES a fraction at commit,
// going back to its value, rather than reading a different number.

import { useRef, useState, type KeyboardEvent } from "react";
import { readLocaleNumber } from "@cobblr/platform-contract/locale-number";
import { typingLocale } from "./NumberField";

/** A whole number from what was typed, or null. A leading minus (hyphen, minus
 *  sign or en dash) is the sign only when negatives are allowed. A fraction
 *  ("7.9") is not a whole number: null, never 79. */
export function readWhole(text: string, allowNegative: boolean): number | null {
  return readTypedNumber(text, { allowNegative, decimal: false });
}

/** The number typed, read the way it was meant, or null when it is not one:
 *  an optional sign (+, hyphen, minus sign, en dash; a minus only when
 *  negatives are allowed), digits, and with `decimal` one point or comma and
 *  more digits. Anything else is null; nothing is stripped to make it fit. */
export function readTypedNumber(text: string, o: { allowNegative: boolean; decimal: boolean }): number | null {
  const t = text.trim().replace(/[−–]/g, "-").replace(/\s+/g, "");
  if (o.decimal) {
    // A decimal is read the way the person's locale writes it: "1.500" on a
    // German phone is fifteen hundred, never one and a half (#4115).
    const signless = t.replace(/^\+/, "");
    const n = readLocaleNumber(signless.startsWith(".") || signless.startsWith(",") || signless.startsWith("-.") || signless.startsWith("-,") ? signless.replace(/^(-?)/, "$10") : signless, typingLocale()).value;
    if (n === null || (n < 0 && !o.allowNegative)) return null;
    return n;
  }
  const m = t.match(/^([+-]?)(\d+)$/);
  if (!m || !(m[2] || m[3])) return null;
  if (m[1] === "-" && !o.allowNegative) return null;
  const n = Number(`${m[2] || "0"}${m[3] ? `.${m[3]}` : ""}`);
  return Number.isFinite(n) ? (m[1] === "-" ? -n : n) : null;
}

/** What the field shows for a value: a signed one shows its plus. */
export function wholeText(n: number, signed: boolean): string {
  return signed && n > 0 ? `+${n}` : String(n).replace("-", "−");
}

export function TypeableNumber({
  value,
  onCommit,
  label,
  allowNegative = false,
  signedText = false,
  className,
  testId,
  text: controlledText,
  onTextChange,
  onRevert,
  decimal = false,
  relativeSigns = false,
}: {
  value: number;
  relativeSigns?: boolean;
  /** A measured amount (metres, kilograms): a decimal point is part of the
   *  number, and the phone opens its decimal keypad. */
  decimal?: boolean;
  /** A whole number the person committed. May equal the value; the caller decides. */
  onCommit: (n: number, before: number) => void;
  label: string;
  allowNegative?: boolean;
  /** Show a "+" before a positive value (a change, not a count). */
  signedText?: boolean;
  className?: string;
  testId?: string;
  /** For a caller that tracks the typed text itself (a live preview of what
   *  the number would do): the text shown, and every edit of it. Escape and an
   *  unreadable entry hand back through these too. */
  text?: string;
  onTextChange?: (text: string) => void;
  /** Escape: the number it had when it was focused. */
  onRevert?: (before: number) => void;
}) {
  const [error, setError] = useState<string | null>(null);
  const [ownText, setOwnText] = useState(wholeText(value, signedText));
  const controlled = controlledText !== undefined && !!onTextChange;
  const text = controlled ? controlledText! : ownText;
  const setText = (t: string) => (controlled ? onTextChange!(t) : setOwnText(t));
  const typing = useRef(false);
  const edited = useRef(false);
  const skip = useRef(false);
  const before = useRef(value);

  const commit = () => {
    typing.current = false;
    const wasEdited = edited.current;
    edited.current = false;
    if (skip.current) {
      skip.current = false;
      if (controlled) onRevert?.(before.current);
      else setText(wholeText(value, signedText));
      return;
    }
    // An untouched count may be fractional or have refreshed while focused.
    const n = !controlled && !wasEdited ? value : readTypedNumber(text, { allowNegative: allowNegative || relativeSigns, decimal });
    if (n === null) {
      if (relativeSigns) setError("Write one number: 26, or -12 to take twelve.");
      else setText(wholeText(value, signedText));
      return;
    }
    setError(null);
    const next = relativeSigns && /^[+−–-]/.test(text.trim()) && wasEdited ? before.current + n : n;
    if (relativeSigns && next < 0) { setError("There is not enough stock to take that many."); return; }
    onCommit(next, !controlled && !wasEdited ? value : before.current);
    // Until the caller confirms its answer, keep the last confirmed number.
    setText(wholeText(value, signedText));
  };
  const onKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Enter") {
      e.preventDefault();
      e.currentTarget.blur();
    } else if (e.key === "Escape") {
      e.preventDefault();
      skip.current = true;
      e.currentTarget.blur();
    }
  };
  return (
    <>
    <input
      type="text"
      inputMode={decimal ? "decimal" : "numeric"}
      pattern={decimal ? (allowNegative || relativeSigns ? "[-−+0-9.,]*" : "[0-9.,]*") : allowNegative || relativeSigns ? "[-−+0-9]*" : "[0-9]*"}
      enterKeyHint="done"
      autoComplete="off"
      aria-label={label}
      data-testid={testId}
      value={controlled || typing.current ? text : wholeText(value, signedText)}
      onFocus={(e) => {
        typing.current = true;
        edited.current = false;
        before.current = value;
        if (!controlled) setOwnText(wholeText(value, signedText));
        e.currentTarget.select();
      }}
      onChange={(e) => {
        if (!typing.current) before.current = value;
        typing.current = true;
        edited.current = true;
        // Letters are dropped; a point or comma is kept even in a whole-number
        // field, so a typed fraction is refused at commit and never read as a
        // different number (#6142).
        setText(e.target.value.replace(allowNegative || relativeSigns ? /[^\d+\-−–.,]/g : /[^\d.,]/g, ""));
        setError(null);
      }}
      onBlur={commit}
      onKeyDown={onKey}
      className={className}
      aria-invalid={!!error}
    />
    {error && <span role="alert" className="block max-w-[14rem] text-[11px] text-ember-600 dark:text-ember-400">{error}</span>}
    </>
  );
}
