// The one way a page puts text on the clipboard.
//
// `navigator.clipboard` exists only on a secure page (https or localhost). A
// Cobblr on a home server is usually opened at http://192.168.x.x, where it is
// undefined: forty buttons called it themselves, half of them said "Copied"
// whatever happened, and a token shown once was lost on trust (#10075).
// copyText falls back to the browser's older copy command, which works without
// https, and its answer is whether the text is on the clipboard.

/** Put text on the clipboard. True only when it is there. */
export async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    /* refused (permission, focus): the older command may still be allowed */
  }
  return copyByCommand(text);
}

function copyByCommand(text: string): boolean {
  if (typeof document.execCommand !== "function") return false;
  const back = document.activeElement as HTMLElement | null;
  // Inside an open dialog, because a dialog that keeps the focus would take it
  // back from a field outside it before the copy ran.
  const home = back?.closest<HTMLElement>('[role="dialog"], dialog') ?? document.body;
  const field = document.createElement("textarea");
  field.value = text;
  field.readOnly = true; // no keyboard slides up on a phone
  field.setAttribute("aria-hidden", "true");
  // In view and 16px: a phone scrolls to an off-screen field and zooms into a small one.
  field.style.cssText = "position:fixed;top:0;left:0;width:1px;height:1px;opacity:0;font-size:16px";
  home.appendChild(field);
  try {
    field.focus({ preventScroll: true });
    field.select();
    field.setSelectionRange(0, text.length);
    return document.execCommand("copy");
  } catch {
    return false;
  } finally {
    field.remove();
    back?.focus?.({ preventScroll: true });
  }
}

interface Says {
  success: (msg: string) => unknown;
  info: (msg: string, opts?: { duration?: number }) => unknown;
}

/** Longer than this the text itself is no use in a message. */
const FITS_IN_A_MESSAGE = 400;

/** What a person reads when the browser would not copy: the text itself when
 *  it is short enough to select from the message. */
export function copyItYourself(text: string): string {
  return text.length <= FITS_IN_A_MESSAGE
    ? `Your browser did not allow the copy. Select this and copy it yourself: ${text}`
    : "Your browser did not allow the copy. Select the text on the page and copy it yourself.";
}

/** copyText for a button on a page with toasts: says `said` once the text is on
 *  the clipboard (null when the button shows that itself), and otherwise hands
 *  the text over to copy by hand. */
export async function copySaying(toast: Says, text: string, said: string | null): Promise<boolean> {
  const done = await copyText(text);
  if (!done) toast.info(copyItYourself(text), { duration: 30_000 });
  else if (said) toast.success(said);
  return done;
}
