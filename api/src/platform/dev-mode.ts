/** The one switch for behaviour that exists only to make development easy: a reset or signup
 *  token handed back in the response instead of emailed, signup open by default, no rate limits,
 *  full error messages. It is COBBLR_DEV_TOKENS=true and nothing else: NODE_ENV is a label some
 *  setups leave unset, so it can no longer open any of these.
 *
 *  A server that is, or says it is, production or staging refuses to boot with the switch on, and
 *  so does one whose public address is not on this machine. The documented self-host paths never
 *  set it. */

const LOOPBACK = /^(localhost|127(\.\d{1,3}){3}|\[?::1\]?|[^.]+\.localhost)$/i;

function hostOf(url: string): string | null {
  try {
    return new URL(url).hostname;
  } catch {
    return null;
  }
}

/** Why the switch may not be on here, or null when it may (or is off). */
export function devModeRefusal(e: NodeJS.ProcessEnv = process.env): string | null {
  const flag = e.COBBLR_DEV_TOKENS;
  if (flag === undefined || flag === "" || flag === "false") return null;
  if (flag !== "true") return `COBBLR_DEV_TOKENS must be true or false, not ${JSON.stringify(flag)}`;
  if (e.NODE_ENV === "production") return "COBBLR_DEV_TOKENS must never be set on a production server: it hands sign-in and reset tokens to whoever asks";
  const label = (e.COBBLR_ENV ?? "").toLowerCase();
  if (label === "production" || label === "staging" || label === "canary") return `COBBLR_DEV_TOKENS must never be set on a ${label} server`;
  const pub = (e.PUBLIC_BASE_URL ?? "").trim();
  if (pub) {
    const host = hostOf(pub);
    if (!host || !LOOPBACK.test(host)) return "COBBLR_DEV_TOKENS is for a server reached only on this machine; this one says its address is " + (host ?? "unreadable");
  }
  if (e.COBBLR_HOSTED === "true") return "COBBLR_DEV_TOKENS must never be set on a hosted server";
  return null;
}

/** True only when the switch is on and allowed. Read at call time, so a test that sets it in-process is seen. */
export function devMode(e: NodeJS.ProcessEnv = process.env): boolean {
  return e.COBBLR_DEV_TOKENS === "true" && devModeRefusal(e) === null;
}
