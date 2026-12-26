// Personal (user-scoped) connections — the data layer + the resolver that
// projects a user's BYO credential into a workspace's AI provider resolution.
//
// A user configures a provider ONCE (e.g. their Ollama key, or the local-AI
// edge bridge) and routes it to chosen workspaces, so it follows them instead
// of being re-added per workspace. Stored in cobblr_meta (keyed by user),
// encrypted with the global creds key. The resolver is DEFAULT-OFF: with no
// route matching, it returns null and AI resolution is byte-for-byte as today.
//
// Routing (see migration 053):
//   mode  'my-calls'          → used only for calls the OWNER personally makes
//         'workspace-default'  → used for any caller / automation in scope
//   scope 'sole_member' | 'owner' | 'all_mine'  → dynamic vs live membership
//         'explicit'           → the workspaces in user_credential_orgs

import { sql } from "kysely";
import { meta } from "../db/meta.js";
import { capabilityFitsKind } from "@cobblr/platform-contract/connection-capability";
import { planRouteRows } from "./credential-routing.js";
import { pickCredential } from "./pick-ai-credential.js";
import { encryptCreds, decryptCreds } from "../db/crypto.js";
import { verificationFrom, type ConnectionVerification } from "@cobblr/platform-contract/connection-verification";
import { edgeTransit } from "@cobblr/platform-contract/edge-channel";

export type RouteMode = "my-calls" | "workspace-default";
export type RouteScope = "sole_member" | "owner" | "all_mine" | "explicit";

/** One workspace's routing for a credential: which org + its per-workspace mode
 *  (Just me / Share with members). The set of routes IS the per-workspace
 *  config — an org with no route is "Off". */
export interface CredentialRoute {
  org_id: string;
  mode: RouteMode;
  /** This is the connection that serves that workspace, when its owner has more
   *  than one routed there. Absent/false = it is routed but not the chosen one
   *  (the most recently touched wins, as before). */
  primary?: boolean;
}

export interface UserCredentialInput {
  provider_id: string;
  /** What this credential is FOR — 'ai-provider' (the original, and the
   *  column's default) or another kind registered under platform().connections.
   *  Every rule in this file is about who owns a credential and where they
   *  routed it, so the kind only ever narrows a lookup. */
  kind?: string;
  label?: string;
  credentials: Record<string, unknown>;
  /** What the platform made it from, when it was made on someone's behalf. */
  origin_key?: string;
  route_mode?: RouteMode;
  route_scope?: RouteScope;
  auto_enable_new?: boolean;
  /** Legacy: explicit workspaces (each gets `route_mode`). Prefer `routes`. */
  org_ids?: string[];
  /** Per-workspace routing (preferred). When provided, the credential is
   *  'explicit'-scoped and each workspace uses its own mode. */
  routes?: CredentialRoute[];
  /** What the save's probe said about the key (connection-verification.ts).
   *  Set by the route that ran the probe, never by a client. */
  verification?: ConnectionVerification | null;
}

export interface UserCredentialView {
  id: string;
  provider_id: string;
  /** Which catalogue this came from, so the page can group a user's AI
   *  connections apart from the rest instead of listing them as one pile. */
  kind: string;
  label: string;
  route_mode: RouteMode;
  route_scope: RouteScope;
  auto_enable_new: boolean;
  org_ids: string[];
  /** Per-workspace routing: the workspaces this credential reaches + each one's
   *  mode (Just me / Share). Empty when the scope is dynamic. */
  routes: CredentialRoute[];
  /** For 'workspace-default' (Share) routes only: the owner-approval state per
   *  org_id, so the sharer sees whether their offer is doing anything yet —
   *  'pending' (owner hasn't approved), 'approved' (accepted, not the active
   *  pick), or 'active' (the workspace's live AI). A share the sharer owns is
   *  auto-approved. Absent org_id = a 'my-calls' route (always works for them). */
  share_status: Record<string, "pending" | "approved" | "active">;
  /** Which credential keys are set (names only — never the secret values). */
  credential_keys: string[];
  /** Values of the NON-SECRET credential fields (base_url, choices like transit /
   *  mcp_relay, model …), so the edit form can pre-fill them. Secret fields are
   *  never included — they stay write-only. Empty unless the caller passes an
   *  `isSecret` predicate (which knows each provider's field secrecy). */
  credential_values: Record<string, string>;
  /** Depends on the user's personal edge agent (the edge-bridge provider, or a
   *  URL provider with bridge transit) — drives the live status indicators. */
  uses_edge: boolean;
  /** What the last probe said about the key; null for a row never checked. */
  verification: ConnectionVerification | null;
  created_at: Date;
  updated_at: Date;
}

/** Normalise an input's routing into per-workspace routes. Prefers `routes`;
 *  falls back to legacy `org_ids` (each inherits the global route_mode). */
function routesOf(input: Partial<UserCredentialInput>): CredentialRoute[] | undefined {
  if (input.routes !== undefined) return input.routes;
  if (input.org_ids !== undefined) {
    const mode = input.route_mode ?? "my-calls";
    return input.org_ids.map((org_id) => ({ org_id, mode }));
  }
  return undefined;
}

/** Replace the per-workspace routing rows for a credential.
 *  Approval rules for a 'workspace-default' (Share) route:
 *   - if the cred owner OWNS that workspace → self-approved immediately;
 *   - if this org was already approved on a prior save → keep the approval
 *     (re-saving routing must not silently un-approve a live share);
 *   - otherwise it's a PENDING offer (approved_at null) the owner must accept.
 *  'my-calls' routes never need approval. */
async function setExplicitRoutes(
  credentialId: string,
  credOwnerId: string,
  routes: CredentialRoute[],
): Promise<void> {
  // Saved twice at once (two tabs, a double press), the delete-then-insert
  // below used to interleave and fail the second save on the one-route key.
  // One credential's routing is rebuilt by one save at a time.
  await meta.transaction().execute(async (trx) => {
    await sql`select pg_advisory_xact_lock(hashtextextended(${`credential-routes:${credentialId}`}, 0))`.execute(trx);
    const existing = await trx
      .selectFrom("user_credential_orgs")
      .selectAll()
      .where("credential_id", "=", credentialId)
      .execute();
    // A connection has one general row per workspace (its route) and a row per
    // job it is ordered for there. The route is rebuilt from `routes`; the
    // per-job orders are kept for every workspace it still reaches, or saving
    // a connection's routing would silently undo them.
    const prevByOrg = new Map(existing.filter((e) => e.capability == null).map((e) => [e.org_id, e]));
    const perJob = existing.filter((e) => e.capability != null);
    await trx.deleteFrom("user_credential_orgs").where("credential_id", "=", credentialId).execute();
    if (routes.length === 0) return;

    // Which of these workspaces does the cred owner actually OWN? (self-share
    // auto-approves; a non-owner offering to share stays pending.)
    const ownerRows = await trx
      .selectFrom("org_memberships")
      .select("org_id")
      .where("org_id", "in", routes.map((r) => r.org_id))
      .where("user_id", "=", credOwnerId)
      .where("role", "=", "owner")
      .execute();
    const ownsOrg = new Set(ownerRows.map((o) => o.org_id));
    const now = new Date();

    // Which of these workspaces already have a LIVE AI, from some other
    // credential? Its owner picked it, and attaching a second key must never
    // quietly take that over.
    const liveElsewhere = new Set(
      (
        await trx
          .selectFrom("user_credential_orgs")
          .select("org_id")
          .where("org_id", "in", routes.map((r) => r.org_id))
          .where("mode", "=", "workspace-default")
          .where("active", "=", true)
          .where("credential_id", "!=", credentialId)
          // Same kind only: a workspace with a live parcel bridge and no AI has
          // a vacancy for an AI, and used to look occupied.
          .where("credential_id", "in", credentialIdsOfKind(await kindOfCredential(credentialId, trx), trx))
          .execute()
      ).map((r) => r.org_id),
    );

    const values = planRouteRows({
      credentialId,
      credOwnerId,
      routes,
      prev: prevByOrg,
      ownsOrg,
      liveElsewhere,
      now,
    });
    await trx
      .insertInto("user_credential_orgs")
      .values(values.map((v) => ({ ...v, rank: prevByOrg.get(v.org_id)?.rank ?? null })))
      .execute();
    const routeOf = new Map(values.map((v) => [v.org_id, v]));
    const kept = perJob.flatMap((j) => {
      const r = routeOf.get(j.org_id);
      return r
        ? [{ credential_id: credentialId, org_id: j.org_id, capability: j.capability, rank: j.rank, mode: r.mode, approved_at: r.approved_at ?? null, approved_by: r.approved_by ?? null, active: r.active ?? false }]
        : [];
    });
    if (kept.length) await trx.insertInto("user_credential_orgs").values(kept).execute();
  });
}

export async function addUserCredential(
  userId: string,
  input: UserCredentialInput,
): Promise<string> {
  // Per-workspace routing implies 'explicit' scope; otherwise honour the
  // dynamic scope (sole_member/owner/all_mine) for back-compat.
  const routes = routesOf(input);
  const scope: RouteScope = routes !== undefined ? "explicit" : (input.route_scope ?? "sole_member");
  const row = await meta
    .insertInto("user_credentials")
    .values({
      user_id: userId,
      kind: input.kind ?? "ai-provider",
      provider_id: input.provider_id,
      label: input.label ?? "",
      credentials_encrypted: encryptCreds(JSON.stringify(input.credentials ?? {})),
      route_mode: input.route_mode ?? "my-calls",
      route_scope: scope,
      auto_enable_new: input.auto_enable_new ?? false,
      ...(input.origin_key ? { origin_key: input.origin_key } : {}),
      ...(input.verification !== undefined ? { verification: (input.verification === null ? null : JSON.stringify(input.verification)) as unknown as Record<string, unknown> | null } : {}),
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  if (scope === "explicit" && routes?.length) {
    await setExplicitRoutes(row.id, userId, routes);
  }
  return row.id;
}

/** Update routing (and/or rotate the secret) on a credential the user owns. */
export async function updateUserCredential(
  userId: string,
  credentialId: string,
  patch: Partial<UserCredentialInput>,
): Promise<boolean> {
  const owned = await meta
    .selectFrom("user_credentials")
    .select(["id", "credentials_encrypted"])
    .where("id", "=", credentialId)
    .where("user_id", "=", userId)
    .executeTakeFirst();
  if (!owned) return false;
  const set: Record<string, unknown> = { updated_at: new Date() };
  if (patch.label !== undefined) set.label = patch.label;
  if (patch.verification !== undefined) set.verification = patch.verification === null ? null : JSON.stringify(patch.verification);
  if (patch.route_mode !== undefined) set.route_mode = patch.route_mode;
  if (patch.auto_enable_new !== undefined) set.auto_enable_new = patch.auto_enable_new;
  if (patch.credentials !== undefined) {
    // MERGE, don't replace: the form sends non-secret fields (base_url, choices)
    // plus only the secrets the user actually re-typed — so a blank secret must
    // KEEP its stored value, not wipe it. Merge the patch over the existing creds.
    let base: Record<string, unknown> = {};
    try {
      base = JSON.parse(decryptCreds(owned.credentials_encrypted)) as Record<string, unknown>;
    } catch {
      base = {};
    }
    const merged = { ...base, ...patch.credentials };
    set.credentials_encrypted = encryptCreds(JSON.stringify(merged));
  }
  // Per-workspace routing wins: providing routes forces 'explicit' scope. Only
  // honour an explicit route_scope patch when no routes are given.
  const routes = routesOf(patch);
  if (routes !== undefined) set.route_scope = "explicit";
  else if (patch.route_scope !== undefined) set.route_scope = patch.route_scope;
  await meta.updateTable("user_credentials").set(set).where("id", "=", credentialId).execute();
  if (routes !== undefined) await setExplicitRoutes(credentialId, userId, routes);
  return true;
}

/** Compare and merge a server-side credential rotation without losing an edit. */
export async function rotateCredentialSecrets(
  credentialId: string,
  providerId: string,
  kind: string,
  expected: Readonly<Record<string, string | undefined>>,
  patch: Readonly<Record<string, string>>,
): Promise<boolean> {
  const row = await meta.selectFrom("user_credentials")
    .select(["credentials_encrypted"])
    .where("id", "=", credentialId).where("provider_id", "=", providerId).where("kind", "=", kind)
    .executeTakeFirst();
  if (!row) return false;
  const current = JSON.parse(decryptCreds(row.credentials_encrypted)) as Record<string, unknown>;
  if (Object.keys(expected).some(key => current[key] !== expected[key])) return false;
  const result = await meta.updateTable("user_credentials")
    .set({ credentials_encrypted: encryptCreds(JSON.stringify({ ...current, ...patch })), updated_at: new Date() })
    .where("id", "=", credentialId).where("provider_id", "=", providerId).where("kind", "=", kind)
    .where("credentials_encrypted", "=", row.credentials_encrypted)
    .executeTakeFirst();
  return result.numUpdatedRows === 1n;
}

/** The stored credentials of a connection the user owns, decrypted, for a
 *  server-side probe only (the Test button re-checks a key nobody can read
 *  back). Null when the connection is not theirs. */
export async function storedUserCredentials(
  userId: string,
  credentialId: string,
): Promise<{ provider_id: string; kind: string; credentials: Record<string, unknown>; verification: ConnectionVerification | null } | null> {
  const owned = await meta
    .selectFrom("user_credentials")
    .select(["provider_id", "kind", "credentials_encrypted", "verification"])
    .where("id", "=", credentialId)
    .where("user_id", "=", userId)
    .executeTakeFirst();
  if (!owned) return null;
  const verification = verificationFrom(owned.verification);
  try {
    return { provider_id: owned.provider_id, kind: owned.kind, credentials: JSON.parse(decryptCreds(owned.credentials_encrypted)) as Record<string, unknown>, verification };
  } catch {
    return { provider_id: owned.provider_id, kind: owned.kind, credentials: {}, verification };
  }
}

/** A stored connection by id alone, decrypted, with its kind and owner: for
 *  the platform's own reads (a capability list, a manifest refresh), never a
 *  route answering a person, which goes through storedUserCredentials and its
 *  owner check. */
export async function storedCredentialById(
  credentialId: string,
): Promise<{ user_id: string; kind: string; provider_id: string; credentials: Record<string, unknown> } | null> {
  const row = await meta
    .selectFrom("user_credentials")
    .select(["user_id", "kind", "provider_id", "credentials_encrypted"])
    .where("id", "=", credentialId)
    .executeTakeFirst();
  if (!row) return null;
  let credentials: Record<string, unknown> = {};
  try {
    credentials = JSON.parse(decryptCreds(row.credentials_encrypted)) as Record<string, unknown>;
  } catch {
    /* an unreadable blob reads as no credentials */
  }
  return { user_id: row.user_id, kind: row.kind, provider_id: row.provider_id, credentials };
}

export async function deleteUserCredential(userId: string, credentialId: string): Promise<boolean> {
  const res = await meta
    .deleteFrom("user_credentials")
    .where("id", "=", credentialId)
    .where("user_id", "=", userId)
    .executeTakeFirst();
  return Number(res.numDeletedRows ?? 0) > 0;
}

export async function listUserCredentials(
  userId: string,
  /** Per-provider secrecy check (from the AI provider catalogue) so we can return
   *  non-secret field values without ever exposing a secret. Omit → no values. */
  isSecret?: (providerId: string, key: string, kind?: string) => boolean,
): Promise<UserCredentialView[]> {
  const rows = await meta
    .selectFrom("user_credentials")
    .selectAll()
    .where("user_id", "=", userId)
    .orderBy("created_at", "desc")
    .execute();
  if (rows.length === 0) return [];
  const orgRows = await meta
    .selectFrom("user_credential_orgs")
    .selectAll()
    .where(
      "credential_id",
      "in",
      rows.map((r) => r.id),
    )
    // The route rows. A per-job order row for the same workspace is not a
    // second route.
    .where("capability", "is", null)
    .execute();
  const routesByCred = new Map<string, CredentialRoute[]>();
  const statusByCred = new Map<string, Record<string, "pending" | "approved" | "active">>();
  for (const o of orgRows) {
    const list = routesByCred.get(o.credential_id) ?? [];
    list.push({ org_id: o.org_id, mode: o.mode, primary: o.active === true });
    routesByCred.set(o.credential_id, list);
    if (o.mode === "workspace-default") {
      const status = statusByCred.get(o.credential_id) ?? {};
      status[o.org_id] = o.active ? "active" : o.approved_at ? "approved" : "pending";
      statusByCred.set(o.credential_id, status);
    }
  }
  return rows.map((r) => ({
    id: r.id,
    provider_id: r.provider_id,
    kind: r.kind,
    label: r.label,
    route_mode: r.route_mode,
    route_scope: r.route_scope,
    auto_enable_new: r.auto_enable_new,
    org_ids: (routesByCred.get(r.id) ?? []).map((x) => x.org_id),
    routes: routesByCred.get(r.id) ?? [],
    share_status: statusByCred.get(r.id) ?? {},
    verification: verificationFrom(r.verification),
    credential_keys: keysOf(r.credentials_encrypted),
    credential_values: nonSecretValues(r.provider_id, r.credentials_encrypted, isSecret ? (id, k) => isSecret(id, k, r.kind) : undefined),
    uses_edge: usesEdge(r.provider_id, r.credentials_encrypted),
    created_at: r.created_at,
    updated_at: r.updated_at,
  }));
}

function keysOf(encrypted: string): string[] {
  try {
    const obj = JSON.parse(decryptCreds(encrypted)) as Record<string, unknown>;
    return Object.keys(obj).filter((k) => !k.startsWith("__"));
  } catch {
    return [];
  }
}

/** The non-secret credential values, for pre-filling the edit form. Skips
 *  internal keys (`__connection_user_id`) and anything the provider marks secret
 *  — with no predicate, returns nothing (safe default: never expose a value). */
function nonSecretValues(
  providerId: string,
  encrypted: string,
  isSecret?: (providerId: string, key: string) => boolean,
): Record<string, string> {
  if (!isSecret) return {};
  try {
    const obj = JSON.parse(decryptCreds(encrypted)) as Record<string, unknown>;
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(obj)) {
      if (k.startsWith("__")) continue;
      if (typeof v === "string" && !isSecret(providerId, k)) out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

/** Does this connection depend on the user's personal edge agent? True for the
 *  dedicated edge-bridge provider AND for any URL provider whose transit rides
 *  the bridge (credentials.transit = "bridge…"). Computed server-side so the
 *  client gets a boolean, never the credential values — it drives the "Edge
 *  bridge ● online/offline" indicators. */
export function usesEdge(providerId: string, encrypted: string): boolean {
  if (providerId === "edge-bridge") return true;
  try {
    const obj = JSON.parse(decryptCreds(encrypted)) as Record<string, unknown>;
    return edgeTransit(obj.transit).viaBridge;
  } catch {
    return false;
  }
}

// ─────────────────── Owner-side: AI-share offers ───────────────────
// A member offering their AI to a workspace ('workspace-default') becomes an
// OFFER the workspace owner approves. These power the owner's review UI.

export interface WorkspaceAiOffer {
  credential_id: string;
  provider_id: string;
  label: string;
  offered_by_user_id: string;
  offered_by_name: string;
  status: "pending" | "approved";
  active: boolean;
  /** The offerer is the owner themselves (self-share — no approval was needed). */
  is_own: boolean;
}

async function isOrgOwner(orgId: string, userId: string): Promise<boolean> {
  const row = await meta
    .selectFrom("org_memberships")
    .select("user_id")
    .where("org_id", "=", orgId)
    .where("user_id", "=", userId)
    .where("role", "=", "owner")
    .executeTakeFirst();
  return !!row;
}

/** Every AI-share offer routed to a workspace (pending + approved), for the
 *  owner's review. */

export interface RoutedConnection {
  credentialId: string;
  providerId: string;
  label: string;
  ownerUserId: string;
  /** The workspace owner has accepted it (or it is the owner's own). */
  approved: boolean;
  /** It is the workspace's current default of this kind. */
  active: boolean;
}

/**
 * The connections of one kind routed INTO a workspace.
 *
 * Exists so a workspace surface can CHOOSE between them - the per-job AI picker
 * needs to offer a personal connection next to the workspace's own providers,
 * and "which connections can this workspace name?" had no seam at all. Distinct
 * from resolve(), which answers "which one serves this call".
 */
export async function listRoutedConnections(
  orgId: string,
  kind = "ai-provider",
): Promise<RoutedConnection[]> {
  const rows = await meta
    .selectFrom("user_credential_orgs as uco")
    .innerJoin("user_credentials as uc", "uc.id", "uco.credential_id")
    .select([
      "uco.credential_id",
      "uco.approved_at",
      "uco.active",
      "uc.provider_id",
      "uc.label",
      "uc.user_id",
    ])
    .where("uco.org_id", "=", orgId)
    .where("uco.mode", "=", "workspace-default")
    .where("uc.kind", "=", kind)
    .execute();
  return rows.map((r) => ({
    credentialId: r.credential_id,
    providerId: r.provider_id,
    label: r.label,
    ownerUserId: r.user_id,
    approved: r.approved_at != null,
    active: r.active === true,
  }));
}

/** Someone else's AI connection that is routed to this workspace but does
 *  not answer this person's calls: kept to its owner ("Just me"), or shared
 *  and not yet approved or made the one in use. When nothing else serves
 *  them, that is why they have no AI here, and it is not their plan or an
 *  allowance (#8855: a member was told both, about a workspace whose owner
 *  had connected Gemini "Just me"). Its owner's name, or null. */
export async function aiKeptByItsOwner(orgId: string, userId: string | null | undefined): Promise<{ ownerName: string } | null> {
  const row = await meta
    .selectFrom("user_credential_orgs as uco")
    .innerJoin("user_credentials as uc", "uc.id", "uco.credential_id")
    .innerJoin("users as u", "u.id", "uc.user_id")
    .select(["u.display_name"])
    .where("uco.org_id", "=", orgId)
    .where("uc.kind", "=", "ai-provider")
    .$if(!!userId, (q) => q.where("uc.user_id", "!=", userId!))
    .where((eb) => eb.or([eb("uco.mode", "=", "my-calls"), eb("uco.approved_at", "is", null), eb("uco.active", "is not", true)]))
    .orderBy("uco.org_id")
    .executeTakeFirst()
    .catch(() => undefined);
  return row ? { ownerName: row.display_name?.trim() || "Someone here" } : null;
}

export async function listWorkspaceAiOffers(orgId: string): Promise<WorkspaceAiOffer[]> {
  const rows = await meta
    .selectFrom("user_credential_orgs as uco")
    .innerJoin("user_credentials as uc", "uc.id", "uco.credential_id")
    .innerJoin("users as u", "u.id", "uc.user_id")
    .select([
      "uco.credential_id",
      "uco.approved_at",
      "uco.active",
      "uc.provider_id",
      "uc.label",
      "uc.user_id as offered_by_user_id",
      "u.display_name as offered_by_name",
    ])
    .where("uco.org_id", "=", orgId)
    .where("uco.mode", "=", "workspace-default")
    // AI only. This table carries every kind of connection, so without it a
    // parcel-tracking bridge routed to the workspace was listed on the AI page
    // as somebody's shared AI.
    .where("uc.kind", "=", "ai-provider")
    .execute();
  const owners = await meta
    .selectFrom("org_memberships")
    .select("user_id")
    .where("org_id", "=", orgId)
    .where("role", "=", "owner")
    .execute();
  const ownerIds = new Set(owners.map((o) => o.user_id));
  return rows.map((r) => {
    const isOwn = ownerIds.has(r.offered_by_user_id);
    // The connection's label ("Claude bridge (your-account)") and provider
    // ("edge-bridge") are the SHARER's private naming — how they set up their own
    // AI is not the recipient workspace's business. Only surface them when the
    // viewer owns the credential (their own share); otherwise the owner sees just
    // "<name>'s AI". The person (offered_by_name) still distinguishes offers.
    return {
      credential_id: r.credential_id,
      provider_id: isOwn ? r.provider_id : "",
      label: isOwn ? r.label : "",
      offered_by_user_id: r.offered_by_user_id,
      offered_by_name: r.offered_by_name ?? "A member",
      status: r.approved_at ? ("approved" as const) : ("pending" as const),
      active: r.active,
      is_own: isOwn,
    };
  });
}

/** Set the ORDER of my own connections in a workspace: first, then next.
 *
 *  Distinct from setActiveWorkspaceAi, which is the ORG OWNER choosing between
 *  approved Share offers. This is the key's owner ordering their own routed
 *  connections — a decision nobody else can make and, until now, nobody could
 *  make at all: two of your own keys in one workspace were settled by whichever
 *  row had the newer updated_at.
 *
 *  `capability` narrows the order to one kind of work ("chat", "identify", …),
 *  because one model is rarely right for a live camera scan AND for chat. Null
 *  sets the workspace's general order, used wherever no capability-specific
 *  order exists.
 *
 *  Ids not listed are left unranked, which sorts after everything ranked.
 */
export async function setMyConnectionOrder(
  userId: string,
  orgId: string,
  orderedCredentialIds: string[],
  capability: string | null = null,
): Promise<boolean | "wrong_kind"> {
  const mine = await meta
    .selectFrom("user_credentials")
    .select(["id", "kind"])
    .where("user_id", "=", userId)
    .execute();
  const myIds = new Set(mine.map((m) => m.id));
  if (orderedCredentialIds.some((id) => !myIds.has(id))) return false;
  if (myIds.size === 0) return true;
  // An AI capability ranks AI connections and a service capability ranks
  // services: the two id spaces share this column and must never mix.
  if (capability != null) {
    const kindOf = new Map(mine.map((m) => [m.id, m.kind]));
    if (orderedCredentialIds.some((id) => !capabilityFitsKind(capability, kindOf.get(id) ?? ""))) return "wrong_kind";
  }

  // Ordered twice at once, the delete-then-insert below interleaved and the
  // second order failed on the per-job key: one workspace's order of a
  // person's connections is rewritten by one request at a time.
  await meta.transaction().execute(async (trx) => {
    await sql`select pg_advisory_xact_lock(hashtextextended(${`connection-order:${userId}:${orgId}`}, 0))`.execute(trx);
    if (capability == null) {
      // Clear the general order for all of MINE here, then write the new one.
      await trx
        .updateTable("user_credential_orgs")
        .set({ rank: null })
        .where("org_id", "=", orgId)
        .where("credential_id", "in", Array.from(myIds))
        .where("capability", "is", null)
        .execute();
    } else {
      await trx
        .deleteFrom("user_credential_orgs")
        .where("org_id", "=", orgId)
        .where("credential_id", "in", Array.from(myIds))
        .where("capability", "=", capability)
        .execute();
    }

    for (const [i, credentialId] of orderedCredentialIds.entries()) {
      const rank = i + 1;
      if (capability == null) {
        await trx
          .updateTable("user_credential_orgs")
          .set({ rank })
          .where("org_id", "=", orgId)
          .where("credential_id", "=", credentialId)
          .where("capability", "is", null)
          .execute();
        continue;
      }
      // A capability-specific order is its OWN row, so it can exist without
      // disturbing the route (mode/approval) the general row carries.
      const general = await trx
        .selectFrom("user_credential_orgs")
        .select(["mode", "approved_at", "approved_by", "active"])
        .where("org_id", "=", orgId)
        .where("credential_id", "=", credentialId)
        .where("capability", "is", null)
        .executeTakeFirst();
      if (!general) continue; // not routed here at all — nothing to rank
      await trx
        .insertInto("user_credential_orgs")
        .values({
          credential_id: credentialId,
          org_id: orgId,
          mode: general.mode,
          approved_at: general.approved_at,
          approved_by: general.approved_by,
          active: general.active,
          rank,
          capability,
        } as never)
        .execute();
    }
  });
  return true;
}


/**
 * THE ACTIVE DEFAULT IS PER KIND, not one slot per workspace.
 *
 * `user_credential_orgs` carries every kind of connection a person can attach
 * (an AI provider, a parcel-tracking bridge, whatever a module registers), and
 * `mode: workspace-default` + `active` means "this is the one this workspace
 * uses" - of ITS OWN KIND. Nothing said so, so four separate places asked
 * "does this workspace already have an active one?" across all kinds at once.
 *
 * Found on the hosted deployment 2026-09-04, by the person it happened to:
 * their workspace held a Gemini key (approved, idle) and a parcel-tracking
 * bridge (active). The bridge answered every "is there already one?" question,
 * so the AI never went live and the workspace reported no AI connected. The
 * same conflation runs the other way too: choosing an AI ran an UPDATE that
 * cleared `active` on every workspace-default row, which switched the parcel
 * bridge off as a side effect of picking a model.
 *
 * So every query about the active default is scoped to one kind.
 */
function credentialIdsOfKind(kind: string, db: typeof meta = meta) {
  return db.selectFrom("user_credentials").select("id").where("kind", "=", kind);
}

/** The kind of one credential, for scoping the queries above. */
async function kindOfCredential(credentialId: string, db: typeof meta = meta): Promise<string> {
  const row = await db
    .selectFrom("user_credentials")
    .select("kind")
    .where("id", "=", credentialId)
    .executeTakeFirst();
  return row?.kind ?? "ai-provider";
}

/** Owner sets which approved AI is THE active workspace default (or none). */
export async function setActiveWorkspaceAi(
  ownerUserId: string,
  orgId: string,
  credentialId: string | null,
): Promise<boolean> {
  if (!(await isOrgOwner(orgId, ownerUserId))) return false;
  // Only this kind's rows. Clearing every workspace-default row would switch
  // off the workspace's parcel bridge because somebody picked a model.
  const kind = credentialId ? await kindOfCredential(credentialId) : "ai-provider";
  await meta
    .updateTable("user_credential_orgs")
    .set({ active: false })
    .where("org_id", "=", orgId)
    .where("mode", "=", "workspace-default")
    .where("credential_id", "in", credentialIdsOfKind(kind))
    .execute();
  if (credentialId) {
    await meta
      .updateTable("user_credential_orgs")
      .set({ active: true })
      .where("org_id", "=", orgId)
      .where("credential_id", "=", credentialId)
      .where("mode", "=", "workspace-default")
      .where("approved_at", "is not", null)
      .execute();
  }
  return true;
}

/** Owner approves a pending AI-share offer. Auto-activates it when the
 *  workspace has no active AI yet (or when `makeActive` is set); otherwise it
 *  stays approved-but-inactive for the owner to switch to. */
export async function approveWorkspaceAiOffer(
  ownerUserId: string,
  orgId: string,
  credentialId: string,
  makeActive = false,
): Promise<boolean> {
  if (!(await isOrgOwner(orgId, ownerUserId))) return false;
  await meta
    .updateTable("user_credential_orgs")
    .set({ approved_at: new Date(), approved_by: ownerUserId })
    .where("org_id", "=", orgId)
    .where("credential_id", "=", credentialId)
    .where("mode", "=", "workspace-default")
    .execute();
  // Of the SAME kind. A parcel bridge is not an AI, and used to answer this.
  const activeExists = await meta
    .selectFrom("user_credential_orgs")
    .select("credential_id")
    .where("org_id", "=", orgId)
    .where("mode", "=", "workspace-default")
    .where("active", "=", true)
    .where("credential_id", "in", credentialIdsOfKind(await kindOfCredential(credentialId)))
    .executeTakeFirst();
  if (makeActive || !activeExists) {
    await setActiveWorkspaceAi(ownerUserId, orgId, credentialId);
  }
  return true;
}

/** Owner declines an offer — removes the share route entirely. */
export async function rejectWorkspaceAiOffer(
  ownerUserId: string,
  orgId: string,
  credentialId: string,
): Promise<boolean> {
  if (!(await isOrgOwner(orgId, ownerUserId))) return false;
  await meta
    .deleteFrom("user_credential_orgs")
    .where("org_id", "=", orgId)
    .where("credential_id", "=", credentialId)
    .where("mode", "=", "workspace-default")
    .execute();
  return true;
}

/** The owners of a workspace (for notifying them of a new offer). */
export async function workspaceOwnerIds(orgId: string): Promise<string[]> {
  const rows = await meta
    .selectFrom("org_memberships")
    .select("user_id")
    .where("org_id", "=", orgId)
    .where("role", "=", "owner")
    .execute();
  return rows.map((r) => r.user_id);
}

export interface ResolvedPersonalProvider {
  credentialId: string;
  providerId: string;
  credentials: Record<string, unknown>;
  label: string;
  /** Who owns this credential. A personal bridge is keyed by USER, so this is
   *  what routes the call down their tunnel — including in workspace-default
   *  mode, where the caller is someone else, or a sweep, where there is none. */
  ownerUserId: string;
}

/**
 * Find a personal credential that applies to (orgId, callerUserId) for a
 * provider that supports the capability. DEFAULT-OFF: returns null when nothing
 * is routed, so the caller falls through to the workspace's own provider.
 *
 * Precedence: the caller's OWN routed credential wins (their own AI for their
 * own calls — works immediately, even a Share offer that's still pending). Else
 * the workspace's chosen shared AI: an APPROVED 'workspace-default' offer,
 * preferring the owner-activated one, then most-recent. `supportsCapability` is
 * supplied by the AI layer (the provider map).
 *
 * `kind` narrows to one family of credential and defaults to AI, so every
 * existing caller keeps its behaviour byte-for-byte. It is a filter and nothing
 * more — none of the rules above differ by kind.
 */
export async function resolvePersonalProvider(
  orgId: string,
  callerUserId: string | null,
  supportsCapability: (providerId: string) => boolean,
  kind = "ai-provider",
  /** What is being invoked ("chat", "identify", …). A workspace can rank its
   *  connections per capability — a fast model for the live camera, a better
   *  one for inbox identification — and this is what selects that ranking. */
  capability?: string,
  /** The workspace's per-job choice, when it named one of these connections. */
  preferCredentialId?: string | null,
  /** Connections already asked for this call and failed: the router's
   *  fallback asks for the next one (#3819). */
  exclude?: ReadonlySet<string>,
): Promise<ResolvedPersonalProvider | null> {
  // FAIL-SAFE: this layer is opt-in + default-off, so if its tables are missing
  // (e.g. a meta DB without migration 053) or any query throws, it must NEVER
  // break core AI resolution — return null and the caller falls through to the
  // workspace provider. (Regression guard: a thrown query here surfaced as a
  // generic ai_error instead of the clean no_ai_provider the degrade path wants.)
  try {
    return await resolvePersonalProviderUnsafe(orgId, callerUserId, supportsCapability, kind, capability, preferCredentialId, exclude);
  } catch {
    return null;
  }
}

async function resolvePersonalProviderUnsafe(
  orgId: string,
  callerUserId: string | null,
  supportsCapability: (providerId: string) => boolean,
  kind: string,
  capability?: string,
  preferCredentialId?: string | null,
  exclude?: ReadonlySet<string>,
): Promise<ResolvedPersonalProvider | null> {
  const members = await meta
    .selectFrom("org_memberships")
    .select(["user_id", "role"])
    .where("org_id", "=", orgId)
    .execute();
  const memberIds = new Set(members.map((m) => m.user_id));
  const ownerIds = new Set(members.filter((m) => m.role === "owner").map((m) => m.user_id));
  const memberCount = members.length;

  const explicitRows = await meta
    .selectFrom("user_credential_orgs")
    .select(["credential_id", "mode", "approved_at", "active", "rank", "capability"])
    .where("org_id", "=", orgId)
    .execute();
  const explicitCredIds = new Set(explicitRows.map((e) => e.credential_id));
  // One row per credential carries the ROUTE (mode, approval). Ranking rows can
  // additionally exist per capability, so the route map keeps the general row
  // and the rank is looked up separately: the capability's own order if it has
  // one, else the workspace's general order.
  const routeByCred = new Map(
    explicitRows.filter((e) => e.capability == null).map((e) => [e.credential_id, e]),
  );
  for (const e of explicitRows) {
    if (!routeByCred.has(e.credential_id)) routeByCred.set(e.credential_id, e);
  }
  const rankOf = (credentialId: string): number | null => {
    const forCapability = capability
      ? explicitRows.find((e) => e.credential_id === credentialId && e.capability === capability)
      : undefined;
    if (forCapability?.rank != null) return forCapability.rank;
    const general = explicitRows.find((e) => e.credential_id === credentialId && e.capability == null);
    return general?.rank ?? null;
  };

  // Candidates = creds owned by a member of this org, plus any explicitly routed
  // here. (Two narrow queries instead of one OR with possibly-empty IN lists.)
  const ownedCreds = memberIds.size
    ? await meta
        .selectFrom("user_credentials")
        .selectAll()
        .where("kind", "=", kind)
        .where("user_id", "in", Array.from(memberIds))
        .execute()
    : [];
  const byId = new Map<string, (typeof ownedCreds)[number]>();
  for (const c of ownedCreds) byId.set(c.id, c);
  if (explicitCredIds.size) {
    const explicitCreds = await meta
      .selectFrom("user_credentials")
      .selectAll()
      // Filtered by kind here too. The routing table is shared across kinds, so
      // without this an explicit route would drag a credential of the WRONG
      // kind into the candidate set and rely on the supports-check to catch it.
      .where("kind", "=", kind)
      .where("id", "in", Array.from(explicitCredIds))
      .execute();
    for (const c of explicitCreds) byId.set(c.id, c);
  }
  const candidates = [...byId.values()];
  if (candidates.length === 0) return null;

  const inScope = (c: (typeof candidates)[number]): boolean => {
    if (!supportsCapability(c.provider_id)) return false;
    switch (c.route_scope) {
      case "sole_member":
        return memberCount === 1 && memberIds.has(c.user_id);
      case "owner":
        return ownerIds.has(c.user_id);
      case "all_mine":
        return memberIds.has(c.user_id);
      case "explicit":
        return explicitCredIds.has(c.id);
      default:
        return false;
    }
  };
  // Per-workspace mode wins for explicit creds; dynamic scopes use the global
  // route_mode. (A Just-me route and a Share route differ only here.)
  const effectiveMode = (c: (typeof candidates)[number]): RouteMode =>
    c.route_scope === "explicit" ? (routeByCred.get(c.id)?.mode ?? c.route_mode) : c.route_mode;

  // 1) The caller's OWN routed cred — their own AI for their own calls, used
  //    immediately regardless of any Share-approval state (offering to share
  //    must never block your own use).
  // Who serves this call is decided in ONE place (pick-ai-credential.ts). What
  // stays here is what only the database knows: whether a candidate is in scope
  // for this workspace at all, and whether a Share offer has been approved.
  const isApproved = (c: (typeof candidates)[number]): boolean => {
    if (effectiveMode(c) !== "workspace-default" || !inScope(c)) return false;
    // Dynamic-scope workspace-default (legacy/owner global) has no per-org row;
    // grandfather it as approved. Explicit offers must be approved.
    const r = routeByCred.get(c.id);
    return c.route_scope === "explicit" ? r?.approved_at != null : true;
  };
  const eligible = candidates.filter((c) => inScope(c) && supportsCapability(c.provider_id) && !exclude?.has(c.id));
  const pick = pickCredential({
    candidates: eligible,
    callerUserId,
    preferCredentialId: preferCredentialId && !exclude?.has(preferCredentialId) ? preferCredentialId : null,
    routeOf: (id: string) => {
      const c = byId.get(id);
      // A Share the owner activated is that workspace's first choice; an
      // explicit rank says so directly and wins over the flag.
      const activated = routeByCred.get(id)?.active === true;
      return {
        rank: rankOf(id) ?? (activated ? 1 : null),
        // An explicit Share serves the workspace only while it is in use.
        // Approved and idle is what the page calls "standing by", and "Stop
        // using shared connections" is exactly clearing this flag: counting
        // an approved Share as serving regardless kept somebody's account
        // paying for a workspace that had stopped (#3842). A dynamic-scope
        // route has no per-workspace row, so it has no flag to clear.
        shared: c ? isApproved(c) && (c.route_scope !== "explicit" || activated) : false,
      };
    },
  });
  if (!pick) return null;

  let credentials: Record<string, unknown> = {};
  try {
    credentials = JSON.parse(decryptCreds(pick.credentials_encrypted)) as Record<string, unknown>;
  } catch {
    return null; // unreadable secret → fall through to the workspace provider
  }
  // Carry the credential OWNER's user id so a user-keyed provider (the edge
  // bridge) can route to the owner's live connection — even in workspace-default
  // mode where the caller differs from the owner. Harmless to providers that
  // ignore it (a BYO key just uses its own fields).
  credentials.__connection_user_id = pick.user_id;
  return {
    credentialId: pick.id,
    providerId: pick.provider_id,
    credentials,
    label: pick.label,
    ownerUserId: pick.user_id,
  };
}
