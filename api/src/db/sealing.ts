// The sealed formats and the keys that open them. No env here: the api binds
// this to its configuration (crypto.ts), the reseal tool to its own.
//
// Named format (v2), which says which key sealed it:
//   text   v2.<key id>.<iv>.<tag>.<ciphertext>      (hex)
//   bytes  "CBS2" | key id (8) | iv (12) | tag (16) | ciphertext
//   key    PBKDF2-HMAC-SHA-256 of the passphrase, which FIPS mode allows
// Unnamed format (the first one), still read and, until a key has been rotated
// or FIPS mode is on the way, still written:
//   text   <iv>.<tag>.<ciphertext>
//   bytes  iv (12) | tag (16) | ciphertext
//   key    scrypt of the passphrase, which FIPS mode cannot run

import { createCipheriv, createDecipheriv, createHmac, pbkdf2Sync, randomBytes, scryptSync } from "node:crypto";
import { fipsOn } from "@cobblr/platform-contract/approved-crypto";
import { credentialKeyId } from "./credential-key-id.js";

export class SealedPayloadError extends Error {
  constructor(message: string, readonly keyId?: string) {
    super(message);
  }
}

const MAGIC = Buffer.from("CBS2", "ascii");
const NAMED_TEXT = /^v2\.[0-9a-f]{16}\.[0-9a-f]{24}\.[0-9a-f]{32}\.(?:[0-9a-f]{2})*$/;
const UNNAMED_TEXT = /^[0-9a-f]{24}\.[0-9a-f]{32}\.(?:[0-9a-f]{2})*$/;
/** For a database query that finds sealed values wherever they are stored. */
export const SEALED_TEXT_SQL_PATTERN = "(v2\\.[0-9a-f]{16}\\.[0-9a-f]{24}\\.|[0-9a-f]{24}\\.[0-9a-f]{32}\\.)";
export const isSealedText = (value: string): boolean => NAMED_TEXT.test(value) || UNNAMED_TEXT.test(value);

interface Key {
  id: string;
  key: Buffer;
}

function namedKey(passphrase: string): Key {
  const key = pbkdf2Sync(passphrase, "cobblr-tenant-creds-v2", 600_000, 32, "sha256");
  return { key, id: createHmac("sha256", key).update("cobblr-tenant-creds-key-id-v2").digest("hex").slice(0, 16) };
}

function unnamedKey(passphrase: string): Key {
  const key = scryptSync(passphrase, "cobblr-tenant-creds-v1", 32);
  return { key, id: credentialKeyId(key) };
}

function memo<T>(make: () => T): () => T {
  let value: T | undefined;
  return () => (value ??= make());
}

function gcmSeal(key: Buffer, plain: Uint8Array, aad?: string): { iv: Buffer; tag: Buffer; ct: Buffer } {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  if (aad) cipher.setAAD(Buffer.from(aad));
  const ct = Buffer.concat([cipher.update(plain), cipher.final()]);
  return { iv, ct, tag: cipher.getAuthTag() };
}

function gcmOpen(key: Buffer, iv: Buffer, tag: Buffer, ct: Buffer, aad?: string): Buffer {
  const decipher = createDecipheriv("aes-256-gcm", key, iv, { authTagLength: 16 });
  if (aad) decipher.setAAD(Buffer.from(aad));
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ct), decipher.final()]);
}

export interface KeyRingOptions {
  /** TENANT_CREDS_ENCRYPTION_KEY: what new values are sealed with. */
  current: string;
  /** Keys that only open. */
  previous?: readonly string[];
  /** Write the named format. */
  named: boolean;
}

export interface KeyRing {
  /** Whether new values are written in the named format. */
  readonly named: boolean;
  /** The id new values are sealed under, in the format being written. */
  currentKeyId(): string;
  /** Whether a held key (current or previous) has this id. */
  holds(keyId: string): boolean;
  /** "current", "previous 1", ... for a key id, or null when not held. */
  labelOf(keyId: string): string | null;
  /** Which key opens a sealed text, without returning what is in it. */
  keyIdOf(payload: string): string | null;
  seal(plaintext: string): string;
  open(payload: string): string;
  sealBytes(plain: Uint8Array): Buffer;
  openBytes(sealed: Uint8Array): Buffer;
}

export function createKeyRing(opts: KeyRingOptions): KeyRing {
  const keys = [opts.current, ...(opts.previous ?? [])].map((passphrase, i) => ({
    label: i === 0 ? "current" : `previous ${i}`,
    named: memo(() => namedKey(passphrase)),
    unnamed: memo(() => unnamedKey(passphrase)),
  }));
  const current = keys[0]!;
  // FIPS mode can neither derive nor use the scrypt key, so it writes named.
  const named = () => opts.named || fipsOn();

  const find = (keyId: string) =>
    keyId.length === 16
      ? keys.find((k) => k.named().id === keyId)
      : fipsOn() ? undefined : keys.find((k) => k.unnamed().id === keyId);

  const unknownKey = (keyId: string) =>
    new SealedPayloadError(`This value was sealed with the key "${keyId}", which this server does not hold. Add that key to TENANT_CREDS_PREVIOUS_KEYS.`, keyId);

  function openUnnamed(iv: Buffer, tag: Buffer, ct: Buffer): { plain: Buffer; key: Key } {
    if (fipsOn()) {
      throw new SealedPayloadError("This value is in the older sealed format, which FIPS mode cannot open. Turn FIPS mode off, run the reseal (docs/operations/FIPS.md), then turn it on again.");
    }
    // GCM authenticates, so trying each held key can only succeed with the right one.
    for (const k of keys) {
      try {
        return { plain: gcmOpen(k.unnamed().key, iv, tag, ct), key: k.unnamed() };
      } catch {
        // pass-catch: not this key, the next one is tried and none is said below
      }
    }
    throw new SealedPayloadError("Neither TENANT_CREDS_ENCRYPTION_KEY nor any key in TENANT_CREDS_PREVIOUS_KEYS opens this value.");
  }

  function openText(payload: string): { plain: Buffer; keyId: string } {
    const parts = payload.split(".");
    if (parts[0] === "v2" && parts.length === 5) {
      const [, keyId, iv, tag, ct] = parts as [string, string, string, string, string];
      const entry = keys.find((k) => k.named().id === keyId);
      if (!entry) throw unknownKey(keyId);
      return { plain: gcmOpen(entry.named().key, Buffer.from(iv, "hex"), Buffer.from(tag, "hex"), Buffer.from(ct, "hex"), `v2.${keyId}`), keyId };
    }
    if (parts.length !== 3) throw new SealedPayloadError("Malformed encrypted credential payload");
    const [iv, tag, ct] = parts as [string, string, string];
    const opened = openUnnamed(Buffer.from(iv, "hex"), Buffer.from(tag, "hex"), Buffer.from(ct, "hex"));
    return { plain: opened.plain, keyId: opened.key.id };
  }

  return {
    get named() {
      return named();
    },
    currentKeyId: () => (named() ? current.named().id : current.unnamed().id),
    holds: (keyId) => !!find(keyId),
    labelOf: (keyId) => find(keyId)?.label ?? null,
    keyIdOf(payload) {
      try {
        return openText(payload).keyId;
      } catch (err) {
        return err instanceof SealedPayloadError ? err.keyId ?? null : null;
      }
    },
    seal(plaintext) {
      const plain = Buffer.from(plaintext, "utf8");
      if (!named()) {
        const s = gcmSeal(current.unnamed().key, plain);
        return `${s.iv.toString("hex")}.${s.tag.toString("hex")}.${s.ct.toString("hex")}`;
      }
      const { id, key } = current.named();
      const s = gcmSeal(key, plain, `v2.${id}`);
      return `v2.${id}.${s.iv.toString("hex")}.${s.tag.toString("hex")}.${s.ct.toString("hex")}`;
    },
    open: (payload) => openText(payload).plain.toString("utf8"),
    sealBytes(plain) {
      if (!named()) {
        const s = gcmSeal(current.unnamed().key, plain);
        return Buffer.concat([s.iv, s.tag, s.ct]);
      }
      const { id, key } = current.named();
      const s = gcmSeal(key, plain, `v2.${id}`);
      return Buffer.concat([MAGIC, Buffer.from(id, "hex"), s.iv, s.tag, s.ct]);
    },
    openBytes(sealed) {
      const b = Buffer.from(sealed);
      let namedId: string | null = null;
      if (b.length >= 40 && b.subarray(0, 4).equals(MAGIC)) {
        namedId = b.subarray(4, 12).toString("hex");
        const entry = keys.find((k) => k.named().id === namedId);
        if (entry) return gcmOpen(entry.named().key, b.subarray(12, 24), b.subarray(24, 40), b.subarray(40), `v2.${namedId}`);
      }
      if (b.length < 28) throw new SealedPayloadError("Malformed encrypted payload");
      try {
        return openUnnamed(b.subarray(0, 12), b.subarray(12, 28), b.subarray(28)).plain;
      } catch (err) {
        // An unnamed payload can begin with the four magic bytes by chance, so
        // the unknown key is only reported once the older format also failed.
        throw namedId ? unknownKey(namedId) : err;
      }
    },
  };
}

/** TENANT_CREDS_PREVIOUS_KEYS: comma separated, or a JSON list of strings (for
 *  keys that contain a comma). Throws with the reason a value is refused. */
export function parsePreviousKeys(raw: string | undefined): string[] {
  const text = (raw || "").trim();
  if (!text) return [];
  let list: unknown;
  if (text.startsWith("[")) {
    try {
      list = JSON.parse(text);
    } catch {
      throw new Error("starts with [ but is not a JSON list of strings");
    }
  } else {
    list = text.split(",").map((k) => k.trim()).filter(Boolean);
  }
  if (!Array.isArray(list) || !list.every((k): k is string => typeof k === "string")) throw new Error("must be a list of strings");
  if (list.some((k) => k.length < 16)) throw new Error("every key must be at least 16 characters, as TENANT_CREDS_ENCRYPTION_KEY is");
  return list;
}
