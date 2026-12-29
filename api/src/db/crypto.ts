// At-rest encryption of credentials and secrets with the instance's key,
// TENANT_CREDS_ENCRYPTION_KEY. The formats and key ids are in sealing.ts.

import { approvedFormatsWanted } from "@cobblr/platform-contract/approved-crypto";
import { env } from "../env.js";
import { createKeyRing } from "./sealing.js";

const previous = env.TENANT_CREDS_PREVIOUS_KEYS ?? [];
// The named format is written once an operator rotates a key or prepares for
// FIPS mode, not before: an older api sharing this database, or one rolled back
// to, cannot read it.
export const keyRing = createKeyRing({
  current: env.TENANT_CREDS_ENCRYPTION_KEY,
  previous,
  named: previous.length > 0 || approvedFormatsWanted(),
});

export const tenantCredsKeyId = keyRing.currentKeyId();

export const encryptCreds = (plaintext: string): string => keyRing.seal(plaintext);
export const decryptCreds = (payload: string): string => keyRing.open(payload);

/** The same key for bytes (a Vault document), so a file is not hex-doubled the
 *  way a credential string is. */
export const encryptBytes = (plain: Uint8Array): Buffer => keyRing.sealBytes(plain);
export const decryptBytes = (sealed: Uint8Array): Buffer => keyRing.openBytes(sealed);
