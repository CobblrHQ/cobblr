// The cryptography of a hand-off (#10043), all of it from `jose`: a recipient
// is an X25519 public key, and a secret leaves as a compact JWE
// (ECDH-ES+A256KW, A256GCM) that only the matching private key opens. No
// function here says anything about a value or a key in an error.

import { createHash, createHmac } from "node:crypto";
import { CompactEncrypt, importJWK } from "jose";
import { env } from "../env.js";

export const HANDOFF_ALG = "ECDH-ES+A256KW";
export const HANDOFF_ENC = "A256GCM";

export const BAD_KEY =
  "That is not an X25519 public key. Paste the public key the recipient's helper printed: 43 characters, or its public JWK.";
export const PRIVATE_KEY =
  "That is a private key. Never paste it anywhere: make a new pair on the recipient and paste only the public key.";

export type ParsedKey = { ok: true; key: string; fingerprint: string } | { ok: false; message: string };

/** The key as stored: the 32 raw bytes, base64url. */
export async function parseRecipientKey(input: unknown): Promise<ParsedKey> {
  if (typeof input !== "string") return { ok: false, message: BAD_KEY };
  let said = input.trim();
  if (said.startsWith("{")) {
    let jwk: Record<string, unknown>;
    try {
      jwk = JSON.parse(said) as Record<string, unknown>;
    } catch {
      return { ok: false, message: BAD_KEY };
    }
    if (jwk.d !== undefined) return { ok: false, message: PRIVATE_KEY };
    if (jwk.kty !== "OKP" || jwk.crv !== "X25519" || typeof jwk.x !== "string") return { ok: false, message: BAD_KEY };
    said = jwk.x;
  }
  if (/PRIVATE KEY/.test(said)) return { ok: false, message: PRIVATE_KEY };
  if (!/^[A-Za-z0-9+/_-]{43}=?$/.test(said)) return { ok: false, message: BAD_KEY };
  const raw = Buffer.from(said, "base64url"); // b64-lenient-ok: a public key in any spelling, stored re-encoded
  if (raw.length !== 32) return { ok: false, message: BAD_KEY };
  const key = raw.toString("base64url");
  // A key nothing can be encrypted to (a low-order point) is refused when it
  // is added, not when the owner approves.
  try {
    await seal(key, "probe");
  } catch {
    return { ok: false, message: BAD_KEY };
  }
  return { ok: true, key, fingerprint: fingerprintOf(key) };
}

export function fingerprintOf(key: string): string {
  const hex = createHash("sha256").update(Buffer.from(key, "base64url")).digest("hex").slice(0, 16); // b64-lenient-ok: names a stored public key, opens nothing
  return hex.match(/.{4}/g)!.join("-");
}

export async function seal(publicKey: string, plaintext: string): Promise<string> {
  const to = await importJWK({ kty: "OKP", crv: "X25519", x: publicKey }, HANDOFF_ALG);
  return new CompactEncrypt(new TextEncoder().encode(plaintext))
    .setProtectedHeader({ alg: HANDOFF_ALG, enc: HANDOFF_ENC, kid: fingerprintOf(publicKey) })
    .encrypt(to);
}

/** A keyed digest of one value, to notice later that it changed. Keyed, so a
 *  short printer code cannot be guessed back out of the row. */
export function valueMac(orgId: string, value: string): string {
  return createHmac("sha256", `cobblr-secret-handoff-mac-v1:${env.TENANT_CREDS_ENCRYPTION_KEY}`)
    .update(`${orgId}\0${value}`)
    .digest("base64url");
}
