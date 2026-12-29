// Password hashing. All password handling funnels through here.
//
// Normally bcrypt with a deliberately costly factor (12 in prod). In FIPS mode,
// and while an instance prepares for it (COBBLR_FIPS_PREPARE), new hashes are
// PBKDF2-HMAC-SHA-512, self-describing by their prefix; both are read outside
// FIPS mode. bcrypt is never run inside it.
//
// BCRYPT_COST overrides the factor — set low (e.g. 4) in CI ONLY, where the
// integration suite creates ~110 throwaway orgs and the prod-grade factor is
// pure wasted CPU. `||` (not `??`) so an empty compose value falls back to 12.

import bcrypt from "bcrypt";
import { approvedFormatsWanted, fipsOn, hashPbkdf2, PBKDF2_PREFIX, verifyPbkdf2 } from "@cobblr/platform-contract/approved-crypto";

const COST = Number(process.env.BCRYPT_COST) || 12;

const isBcrypt = (hash: string): boolean => hash.startsWith("$2");

export async function hashPassword(plain: string): Promise<string> {
  return approvedFormatsWanted() ? hashPbkdf2(plain) : bcrypt.hash(plain, COST);
}

export async function verifyPassword(plain: string, hash: string): Promise<boolean> {
  if (hash.startsWith(PBKDF2_PREFIX)) return verifyPbkdf2(plain, hash);
  if (fipsOn()) {
    // Spend what a real check costs, so the time says nothing about the account.
    await hashPbkdf2(plain);
    return false;
  }
  return bcrypt.compare(plain, hash);
}

/** A bcrypt hash to replace now that the password is known to be right. */
export const needsRehash = (hash: string): boolean => approvedFormatsWanted() && isBcrypt(hash);

/** A password this server can no longer check: only a reset brings it back. */
export const passwordNeedsReset = (hash: string): boolean => fipsOn() && isBcrypt(hash);

/** Said after "that did not match" in FIPS mode. It is said for every refusal,
 *  so it does not tell a stranger which accounts exist. */
export const fipsResetHint = (): string =>
  fipsOn() ? " If you have not signed in since this server turned on FIPS mode, reset your password." : "";

export const CURRENT_PASSWORD_UNCHECKABLE =
  "Your password was set before this server turned on FIPS mode and can no longer be checked. Reset it from the sign-in page, then try again.";
