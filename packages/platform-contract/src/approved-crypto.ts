// The one seam for algorithms FIPS mode does not approve (docs/operations/FIPS.md).
// Node-only: server code imports it, the web never does.
//
// The process is in FIPS mode when OpenSSL's default properties are fips=yes
// (crypto.getFips()), so callers ask the runtime instead of passing a flag around.

import { createCipheriv, createHash, createHmac, generateKeyPairSync, getFips, pbkdf2, pbkdf2Sync, randomBytes, scryptSync, setFips, timingSafeEqual } from "node:crypto";

export class NotApprovedError extends Error {
  readonly code = "not_approved_in_fips_mode";
  readonly status = 422;
}

export const fipsOn = (): boolean => getFips() === 1;

/** New hashes and sealed values take the approved formats: FIPS mode is on, or
 *  the operator is moving an instance towards it (COBBLR_FIPS_PREPARE). */
export const approvedFormatsWanted = (): boolean => fipsOn() || process.env.COBBLR_FIPS_PREPARE === "true";

/** Turn FIPS mode on for this process, or throw with a sentence saying why it
 *  cannot be. setFips alone succeeds on a machine with no FIPS provider and
 *  every algorithm then fails at first use, so the provider is proven here. */
export function enableFipsMode(): void {
  const refuse = (why: string) =>
    new Error(`COBBLR_FIPS_MODE is true but the OpenSSL FIPS provider is not available: ${why}. Install and configure it, or set COBBLR_FIPS_MODE=false (docs/operations/FIPS.md).`);
  try {
    setFips(true);
  } catch (err) {
    throw refuse((err as Error).message);
  }
  try {
    createHash("sha256").update("probe").digest();
    createHmac("sha256", "cobblr-fips-probe-key").update("probe").digest();
    createCipheriv("aes-256-gcm", Buffer.alloc(32), Buffer.alloc(12)).update("probe");
    pbkdf2Sync("cobblr-fips-probe-password", "cobblr-fips-probe-salt", 1000, 32, "sha256");
  } catch (err) {
    throw refuse(`approved algorithms cannot be loaded (${(err as Error).message})`);
  }
  let md5Works = true;
  try {
    createHash("md5").update("probe").digest();
  } catch {
    md5Works = false;
  }
  if (md5Works) throw new Error("COBBLR_FIPS_MODE is true but this OpenSSL still allows MD5, so non-approved algorithms are not being refused. Check the OpenSSL configuration (docs/operations/FIPS.md).");
}

/** Whether Ed25519 works here: some validated FIPS providers leave it out. */
export function ed25519Available(): boolean {
  try {
    generateKeyPairSync("ed25519");
    return true;
  } catch {
    return false;
  }
}

/** SHA-1 as a name for stored things (cache keys, change detection, database
 *  role names) where the value must not change. Never for a signature, a
 *  password or a token. The FIPS provider carries SHA-1 for such uses. */
export function identifierSha1(data: string | Uint8Array, encoding: "hex" | "base64" = "hex"): string {
  return createHash("sha1").update(data).digest(encoding);
}

/** MD5 where a device's own protocol demands it (a transfer checksum). */
export function deviceProtocolMd5(data: Uint8Array, device: string): string {
  if (fipsOn()) throw new NotApprovedError(`${device} needs an MD5 checksum, which FIPS mode does not allow. Send the file to it another way.`);
  return createHash("md5").update(data).digest("hex");
}

// PBKDF2-HMAC-SHA-512 at the OWASP 2023 count, stored self-describing:
// pbkdf2-sha512$<iterations>$<salt>$<hash>, both base64url.
export const PBKDF2_PREFIX = "pbkdf2-sha512$";
const ITERATIONS = 210_000;

const derive = (plain: string, salt: Buffer, iterations: number): Promise<Buffer> =>
  new Promise((resolve, reject) => pbkdf2(plain, salt, iterations, 64, "sha512", (err, key) => (err ? reject(err) : resolve(key))));

export async function hashPbkdf2(plain: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await derive(plain, salt, ITERATIONS);
  return `${PBKDF2_PREFIX}${ITERATIONS}$${salt.toString("base64url")}$${key.toString("base64url")}`;
}

export async function verifyPbkdf2(plain: string, stored: string): Promise<boolean> {
  const [, iterations, salt, want] = stored.split("$");
  if (!iterations || !salt || !want) return false;
  const count = Number(iterations);
  if (!Number.isInteger(count) || count < 1000) return false;
  const expected = Buffer.from(want, "base64url"); // b64-lenient-ok: the hash this server stored, never a value from the request
  const got = await derive(plain, Buffer.from(salt, "base64url"), count); // b64-lenient-ok: the salt this server stored
  return got.length === expected.length && timingSafeEqual(got, expected);
}

// Station PINs. Short codes guarded by a try limit, hashed synchronously.
const PIN_ITERATIONS = 210_000;

export function hashPin(pin: string): string {
  const salt = randomBytes(12).toString("base64url");
  if (!approvedFormatsWanted()) return `${salt}:${scryptSync(pin, salt, 32).toString("base64url")}`;
  return `${PBKDF2_PREFIX}${PIN_ITERATIONS}$${salt}$${pbkdf2Sync(pin, salt, PIN_ITERATIONS, 64, "sha512").toString("base64url")}`;
}

/** A PIN set before FIPS mode was on, which it cannot check: set it again. */
export const pinNeedsSettingAgain = (stored: string | null | undefined): boolean => !!stored && fipsOn() && !stored.startsWith(PBKDF2_PREFIX);

export function pinMatches(stored: string | null | undefined, pin: unknown): boolean {
  if (!stored || typeof pin !== "string" || pinNeedsSettingAgain(stored)) return false;
  let salt: string | undefined;
  let want: string | undefined;
  let got: Buffer;
  if (stored.startsWith(PBKDF2_PREFIX)) {
    const [, iterations, s, w] = stored.split("$");
    if (!iterations || !s || !w) return false;
    want = w;
    got = pbkdf2Sync(pin, s, Number(iterations), 64, "sha512");
  } else {
    [salt, want] = stored.split(":");
    if (!salt || !want) return false;
    got = scryptSync(pin, salt, 32);
  }
  const expected = Buffer.from(want, "base64url"); // b64-lenient-ok: the hash this server stored, never a value from the request
  return got.length === expected.length && timingSafeEqual(got, expected);
}
