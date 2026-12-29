// PINs are kept as salted hashes, in the format this server is allowed to use.
// The hash never leaves the server.
import { hashPin as hashOf, pinMatches } from "@cobblr/platform-contract/approved-crypto";

export const PIN_PATTERN = /^\d{4,8}$/;

export async function hashPin(pin: string): Promise<string> {
  return hashOf(pin);
}

/** False for a missing hash too, after the same work, so an unknown worker takes as long as a wrong PIN. */
export async function verifyPin(pin: string, stored: string | null | undefined): Promise<boolean> {
  if (stored) return pinMatches(stored, pin);
  hashOf(pin);
  return false;
}
