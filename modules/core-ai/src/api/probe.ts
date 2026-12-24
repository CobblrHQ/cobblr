import { platform } from "@cobblr/platform-contract";
import { verificationOf, type ConnectionVerification } from "@cobblr/platform-contract/connection-verification";
import { connectionTestSaid } from "@cobblr/platform-contract/ai-verify";
import type { CredentialDoor } from "@cobblr/platform-contract/provider-reason";

/**
 * The probe a save runs before a key is presented as ready (#2895): the
 * provider's cheapest call, no workspace data, and the verdict becomes the
 * row's verification. A provider with no probe is "unverified" by
 * construction and says so.
 */
export async function probeForSave(providerId: string, credentials: Record<string, unknown>, orgId: string, door: CredentialDoor = "form"): Promise<ConnectionVerification> {
  const def = platform().ai.getProvider(providerId);
  // A credential-less provider (a local model with its default address, the
  // replay double) has nothing to reject; only a probe the provider can run
  // says anything, and one that cannot is "unverified" by construction.
  if (!Object.values(credentials).some((v) => typeof v === "string" && v.trim()) && !def?.testConnection) {
    return { state: "unverified", at: new Date().toISOString(), message: "This provider has no way to be tested from here." };
  }
  if (!def?.testConnection) return { state: "unverified", at: new Date().toISOString(), message: "This provider has no way to be tested from here." };
  try {
    const probe = await def.testConnection({ ...credentials, __org_id: orgId });
    // Said for the form the key is in, unless the caller says otherwise.
    const model = typeof credentials.model === "string" && credentials.model.trim() ? credentials.model.trim() : null;
    return verificationOf(connectionTestSaid(probe, door), model);
  } catch {
    return verificationOf(connectionTestSaid({ ok: false, reason: "unknown", provider: def.label }, door));
  }
}
