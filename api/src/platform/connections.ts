// The registry behind /me/connections — providers a USER connects, as opposed
// to ones a workspace owns.
//
// AI was the first kind and for a while the only one, so the surface hardcoded
// it: the catalogue WAS the AI provider list, and anything else was rejected
// with "No such AI provider." That was a naming accident rather than a design.
// Look at user-credentials.ts and nothing in it mentions AI — the per-workspace
// routing, the owner-approval flow for a shared connection, and the precedence
// rules are all about WHO a credential belongs to and WHERE they pointed it.
//
// So a second kind is a registration here, not a second copy of any of that.
// AI keeps its own catalogue (it carries capabilities + models this shape has
// no place for) and is projected in; other kinds register directly.

import type { AiConnectionTest, ConnectionProviderDef, ConnectionTestContext, ResolvedConnection } from "@cobblr/platform-contract";
import * as aiImpl from "./ai.js";
import { meta } from "../db/meta.js";
import { addUserCredential, listRoutedConnections, resolvePersonalProvider, storedCredentialById } from "./user-credentials.js";

/** The kind AI credentials have carried since migration 053. Existing rows say
 *  this, so it stays the wire value rather than being tidied to "ai". */
export const AI_KIND = "ai-provider";

const registered = new Map<string, ConnectionProviderDef>();

export function registerProvider(p: ConnectionProviderDef): void {
  registered.set(p.id, p);
}

/** Providers that exist only while something else says so (a service
 *  adapter is a built-in that may or may not be installed), read at the time
 *  of asking so the order modules register in never matters. */
const sources: Array<() => ConnectionProviderDef[]> = [];
export function registerProviderSource(list: () => ConnectionProviderDef[]): void {
  sources.push(list);
}
function sourced(): ConnectionProviderDef[] {
  return sources.flatMap((list) => {
    try {
      return list();
    } catch {
      return [];
    }
  });
}

/** AI's providers in this shape, so one catalogue serves the whole page.
 *
 *  `rank` comes along. It used to be dropped here, which worked by accident:
 *  aiImpl.listProviders() is already rank-sorted, so the ORDER survived while
 *  the reason for it did not. Nothing downstream could sort, re-sort, or say
 *  why one provider led — and the picker's default is literally `providers[0]`,
 *  so the most consequential value on that screen rested on an ordering no
 *  consumer could see. */
function aiProviders(): ConnectionProviderDef[] {
  return aiImpl.listProviders().map((p) => ({
    id: p.id,
    kind: AI_KIND,
    label: p.label,
    credentials: p.credentials,
    rank: p.rank,
  }));
}

/** Every provider, rank-ordered across BOTH registries.
 *
 *  Concatenating the two lists put every AI provider ahead of every other kind
 *  regardless of rank, which is a decision nobody made — it was the order the
 *  two registries happened to be written in. Unranked providers keep their
 *  registration order behind the ranked ones, the same rule ai.ts uses. */
export function listProviders(kind?: string): ConnectionProviderDef[] {
  const all = [...aiProviders(), ...registered.values(), ...sourced()]
    .map((p, i) => ({ p, i }))
    .sort(
      (a, b) =>
        (a.p.rank ?? Number.MAX_SAFE_INTEGER) - (b.p.rank ?? Number.MAX_SAFE_INTEGER) || a.i - b.i,
    )
    .map(({ p }) => p);
  return kind ? all.filter((p) => p.kind === kind) : all;
}

export function getProvider(id: string): ConnectionProviderDef | null {
  // A registered provider wins a name collision with an AI one. Neither ships
  // with a clashing id today; deciding it here beats an order-dependent answer.
  return registered.get(id) ?? aiProviders().find((p) => p.id === id) ?? sourced().find((p) => p.id === id) ?? null;
}

/** The definition a STORED connection answers to: its provider by id, else
 *  the definition that stands for its whole kind (a service is named by its
 *  own manifest id, which nothing registers ahead of time). Every read of a
 *  stored row goes through here, so a service's Test, delete and secrecy
 *  resolve like any other connection's. */
export function providerFor(providerId: string, kind: string | null | undefined): ConnectionProviderDef | null {
  const byId = getProvider(providerId);
  if (byId) return byId;
  if (!kind) return null;
  return (
    [...registered.values()].find(
      (p) => p.kind === kind && (typeof p.anyProviderOfKind === "function" ? p.anyProviderOfKind(providerId) : p.anyProviderOfKind === true),
    ) ?? null
  );
}

export function workspaceRefusal(providerId: string, orgId: string | null): string | null {
  return aiImpl.getProvider(providerId)?.workspaceRefusal?.(orgId) ?? null;
}

/** Run a connection's own probe. AI keeps its catalogue's probe (models and
 *  the photo check ride on it); every other kind uses its definition's. */
export async function testConnection(
  providerId: string,
  kind: string | null,
  credentials: Record<string, unknown>,
  ctx: ConnectionTestContext,
): Promise<AiConnectionTest> {
  const withOwner = { ...credentials, __connection_user_id: ctx.userId, __org_id: ctx.orgId };
  const ai = !kind || kind === AI_KIND ? aiImpl.getProvider(providerId) : null;
  if (ai) return ai.testConnection ? await ai.testConnection(withOwner) : { ok: true, note: "provider has no test implementation; assumed ok" };
  const def = providerFor(providerId, kind);
  if (!def?.testConnection) return { ok: true, note: "provider has no test implementation; assumed ok" };
  return await def.testConnection(withOwner, ctx);
}

/** Whether a connection's provider can be probed at all: a save of one that
 *  cannot is recorded "unverified", never presented as working. */
export function canTest(providerId: string, kind: string | null): boolean | null {
  const ai = !kind || kind === AI_KIND ? aiImpl.getProvider(providerId) : null;
  if (ai) return !!ai.testConnection;
  const def = providerFor(providerId, kind);
  return def ? !!def.testConnection : null;
}

/** The capability ids a stored connection can be ranked for. AI's are the
 *  capabilities its provider serves; another kind's come from its definition. */
export async function capabilities(credentialId: string): Promise<string[]> {
  const row = await storedCredentialById(credentialId);
  if (!row) return [];
  if (row.kind === AI_KIND) {
    const def = aiImpl.getProvider(row.provider_id);
    return def ? Object.keys(def.capabilities).filter((c) => def.capabilities[c as keyof typeof def.capabilities]) : [];
  }
  const def = providerFor(row.provider_id, row.kind);
  if (!def?.capabilities) return [];
  return await def.capabilities({ ...row.credentials, __connection_user_id: row.user_id }, { userId: row.user_id, orgId: null, credentialId });
}

/** Per-(provider, field) secrecy across BOTH catalogues, so a value can be
 *  returned for pre-filling a form only when its provider says it is not a
 *  secret. An unknown provider or field is treated as secret — the safe way to
 *  be wrong is to withhold. */
export function secretLookup(): (providerId: string, key: string, kind?: string) => boolean {
  const map = new Map<string, Set<string>>();
  for (const p of listProviders()) {
    const secrets = new Set<string>();
    for (const [k, def] of Object.entries(p.credentials ?? {})) if (def.secret) secrets.add(k);
    map.set(p.id, secrets);
  }
  // A row named by something nobody registers (a service's manifest id)
  // answers through its kind's definition, so its address can pre-fill the
  // edit form while its key still never leaves.
  return (providerId, key, kind) => {
    const own = map.get(providerId) ?? (kind ? map.get(providerFor(providerId, kind)?.id ?? "") : undefined);
    return own ? own.has(key) : true;
  };
}

export async function resolve(
  kind: string,
  orgId: string,
  callerUserId: string | null,
): Promise<ResolvedConnection | null> {
  // "Supports" for a non-AI kind is simply "registered under this kind". The
  // kind is also filtered in SQL; this guards the case where a provider was
  // un-registered (a module disabled) while its rows remain.
  const supported = (id: string): boolean => registered.get(id)?.kind === kind;
  const found = await resolvePersonalProvider(orgId, callerUserId, supported, kind);
  if (!found) return null;
  return {
    credentialId: found.credentialId,
    providerId: found.providerId,
    credentials: found.credentials,
    label: found.label,
    ownerUserId: found.ownerUserId,
  };
}

export async function createWorkspaceConnection(input: {
  orgId: string;
  kind: string;
  providerId: string;
  label: string;
  credentials: Record<string, unknown>;
  originKey: string;
  note?: string;
}): Promise<{ credentialId: string; created: boolean }> {
  const made = async () =>
    (await meta.selectFrom("user_credentials").select("id").where("origin_key", "=", input.originKey).executeTakeFirst())?.id ?? null;
  const already = await made();
  if (already) return { credentialId: already, created: false };
  const owner = await meta
    .selectFrom("org_memberships")
    .select("user_id")
    .where("org_id", "=", input.orgId)
    .where("role", "=", "owner")
    .orderBy("joined_at", "asc")
    .executeTakeFirst();
  if (!owner) throw new Error(`workspace ${input.orgId} has no owner to hold the connection`);
  try {
    const credentialId = await addUserCredential(owner.user_id, {
      kind: input.kind,
      provider_id: input.providerId,
      label: input.label,
      credentials: input.credentials,
      origin_key: input.originKey,
      routes: [{ org_id: input.orgId, mode: "workspace-default" }],
      verification: { state: "unverified", at: new Date().toISOString(), message: input.note ?? "Made for this workspace; press Test to check it." },
    });
    return { credentialId, created: true };
  } catch (err) {
    // Two heals at once: the index keeps one, and the loser returns it.
    const raced = await made();
    if (raced) return { credentialId: raced, created: false };
    throw err;
  }
}

/** The connections of one kind routed into a workspace — the choosable set. */
export async function routedTo(kind: string, orgId: string) {
  return await listRoutedConnections(orgId, kind);
}
