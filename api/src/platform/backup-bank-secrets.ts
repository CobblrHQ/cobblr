import { platform } from "@cobblr/platform-contract";
import { decryptCreds, encryptCreds, tenantCredsKeyId, keyRing } from "../db/crypto.js";

const columns: Record<string, string> = {
  accounting_banks: "account_sealed",
  accounting_payees: "account_sealed",
  accounting_payment_runs: "ach_sealed",
};
export function bankSecretsTable(table: string): boolean { return Object.hasOwn(columns, table); }

export const BANK_DETAILS_NEEDED = "restore:enter-payment-details";

export async function captureBankSecrets(orgId: string, table: string, raw: Record<string, unknown>): Promise<Record<string, unknown>> {
  const column = columns[table];
  if (!column || !raw[column]) return raw;
  let portable: unknown;
  try {
    const value = await platform().integrations.decryptCredentials(orgId, String(raw[column]));
    portable = { key_id: tenantCredsKeyId, ciphertext: encryptCreds(JSON.stringify(value)) };
  } catch { portable = { unavailable: true }; }
  return { ...raw, [column]: { backup_bank_secret: portable } };
}

export async function restoreBankSecrets(orgId: string, table: string, raw: Record<string, unknown>, reenter: Array<{ table: string; field: string }>): Promise<Record<string, unknown>> {
  const column = columns[table];
  if (!column || !raw[column]) return raw;
  const envelope = raw[column] as { backup_bank_secret?: { key_id?: string; ciphertext?: string } };
  const secret = envelope.backup_bank_secret;
  try {
    if (!secret?.key_id || !keyRing.holds(secret.key_id) || !secret.ciphertext) throw new Error("unavailable");
    const value = JSON.parse(decryptCreds(secret.ciphertext)) as Record<string, unknown>;
    return { ...raw, [column]: await platform().integrations.encryptCredentials(orgId, value) };
  } catch {
    reenter.push({ table, field: `${String(raw.bank_name ?? raw.name ?? raw.id)}.${column}` });
    return { ...raw, [column]: BANK_DETAILS_NEEDED };
  }
}
