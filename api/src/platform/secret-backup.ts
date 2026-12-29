import { isStoredSecret, type StoredSecretField } from "@cobblr/platform-contract/secret-field";
import { decryptCreds, encryptCreds, keyRing, tenantCredsKeyId } from "../db/crypto.js";

function mapSecrets<T>(row: T, transform: (secret: StoredSecretField, path: string) => StoredSecretField | null): T {
  function visit(value: unknown, path: string): unknown {
    if (isStoredSecret(value)) return transform(value, path);
    if (Array.isArray(value)) return value.map((v, i) => visit(v, `${path}[${i}]`));
    if (!value || typeof value !== "object" || value instanceof Date || value instanceof Uint8Array) return value;
    return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, visit(child, path ? `${path}.${key}` : key)]));
  }
  return visit(row, "") as T;
}

export function captureBackupSecrets<T>(row: T): T {
  return mapSecrets(row, secret => ({ ...secret, key_id: secret.key_id ?? tenantCredsKeyId }));
}

/** `unopened`: when given, a secret this server cannot open (sealed by another
 *  server's key, or damaged) restores EMPTY and its field path is pushed here,
 *  so the restore finishes and the person is told what to enter again. Without
 *  it such a secret throws. */
export function rebindBackupSecrets<T>(orgId: string, row: T, unopened?: string[]): T {
  return mapSecrets(row, (secret, path) => {
    const giveUp = (message: string): null => {
      if (!unopened) throw new Error(message);
      unopened.push(path);
      return null;
    };
    if (secret.key_id && !keyRing.holds(secret.key_id)) return giveUp(`This backup's encryption key is not available: it was sealed with the key "${secret.key_id}". Add it to TENANT_CREDS_PREVIOUS_KEYS.`);
    let payload: { orgId: string; field: string; value: string };
    try {
      payload = JSON.parse(decryptCreds(secret.ciphertext));
      if (typeof payload.orgId !== "string" || typeof payload.field !== "string" || typeof payload.value !== "string") throw new Error();
    } catch { return giveUp("An encrypted secret in this backup could not be restored."); }
    return { ...secret, key_id: tenantCredsKeyId, ciphertext: encryptCreds(JSON.stringify({ ...payload, orgId })) };
  });
}
