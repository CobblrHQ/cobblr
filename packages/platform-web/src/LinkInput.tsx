import { useEffect, useId, useRef, useState, type InputHTMLAttributes } from "react";
import { readTypedLink, type TypedLink } from "@cobblr/platform-contract/typed-link";

export type LinkInputProps = Omit<InputHTMLAttributes<HTMLInputElement>, "type" | "value" | "onChange" | "inputMode"> & {
  value: string;
  onValue: (text: string) => void;
  /** How the typed text is read: a web link by default; a server address reads it with readServerAddress (AddressInput). */
  read?: (typed: string) => TypedLink;
};

/** A web link a person types, read through readTypedLink (#9708).
 *  "supplier.example/x" becomes https:// when the field is left, another
 *  scheme or words are refused in Cobblr's sentence, and a form will not
 *  submit past a refused link. The form still reads the value through
 *  readTypedLink where it saves, since Enter submits before the field is left. */
export function LinkInput({ value, onValue, onBlur, onInvalid, className, read = readTypedLink, ...rest }: LinkInputProps) {
  const ref = useRef<HTMLInputElement>(null);
  const id = useId();
  const [refusal, setRefusal] = useState<string | null>(null);
  useEffect(() => {
    const link = read(value);
    ref.current?.setCustomValidity(link.ok ? "" : link.reason);
  }, [value, read]);
  return (
    <>
      <input
        {...rest}
        ref={ref}
        type="text"
        inputMode="url"
        autoCapitalize="none"
        autoCorrect="off"
        spellCheck={false}
        value={value}
        className={className}
        aria-invalid={refusal ? true : undefined}
        aria-describedby={refusal ? id : rest["aria-describedby"]}
        onChange={(e) => {
          setRefusal(null);
          onValue(e.target.value);
        }}
        onBlur={(e) => {
          const link = read(e.target.value);
          if (!link.ok) setRefusal(link.reason);
          else if (link.url && link.url !== e.target.value.trim()) onValue(link.url);
          onBlur?.(e);
        }}
        onInvalid={(e) => {
          const link = read(e.currentTarget.value);
          if (!link.ok) setRefusal(link.reason);
          onInvalid?.(e);
        }}
      />
      {refusal && (
        <span id={id} role="alert" data-testid="link-refused" className="mt-1 block basis-full text-xs text-ember-600 dark:text-ember-400">
          {refusal}
        </span>
      )}
    </>
  );
}
