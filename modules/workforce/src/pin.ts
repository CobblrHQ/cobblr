// PINs are kept as salted scrypt hashes. The hash never leaves the server.
import { randomBytes, scrypt, timingSafeEqual } from "node:crypto";

const KEY_LENGTH = 32;

const derive = (pin: string, salt: Buffer): Promise<Buffer> =>
  new Promise((resolve, reject) => scrypt(pin, salt, KEY_LENGTH, (err, key) => (err ? reject(err) : resolve(key))));

export const PIN_PATTERN = /^\d{4,8}$/;

export async function hashPin(pin: string): Promise<string> {
  const salt = randomBytes(16);
  return `scrypt$${salt.toString("base64")}$${(await derive(pin, salt)).toString("base64")}`;
}

/** False for a missing hash too, after the same work, so an unknown worker takes as long as a wrong PIN. */
export async function verifyPin(pin: string, stored: string | null | undefined): Promise<boolean> {
  const [scheme, salt, hash] = (stored ?? "").split("$");
  if (scheme !== "scrypt" || !salt || !hash) {
    await derive(pin, Buffer.alloc(16));
    return false;
  }
  const expected = Buffer.from(hash, "base64");
  const got = await derive(pin, Buffer.from(salt, "base64"));
  return expected.length === got.length && timingSafeEqual(expected, got);
}
