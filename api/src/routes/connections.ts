// /api/v1/me/connections — personal (user-scoped) credential manager.
//
// A user configures a provider ONCE and routes it to chosen workspaces (so it
// follows them instead of being re-added per workspace). The credential's
// secret lives encrypted in cobblr_meta; the AI resolver projects it into a
// workspace per its routing policy (see platform/user-credentials.ts). Secrets
// are write-only — never returned (the list shows which keys are set, not their
// values).

import { anothersKey, anothersKeyRefusal } from "@cobblr/platform-contract/ai-keys";
import { connectionTestSaid } from "@cobblr/platform-contract/ai-verify";
import { createApprovalRequest, decideApprovalRequest, withdrawApprovalRequest } from "../platform/approvals.js";
import { productName } from "../platform/product-name.js";
import { Router, type Request, type Response } from "express";
import { platform } from "@cobblr/platform-contract";
import { z } from "zod";
import { meta } from "../db/meta.js";
import { requireAuth } from "../auth/middleware.js";
import { withTenant } from "../middleware/tenant.js";
import * as aiImpl from "../platform/ai.js";
import * as connectionProviders from "../platform/connections.js";
import { notifyAccount } from "../platform/notifications.js";
import { emailableUrl, pointTo } from "../platform/link-origin.js";
import { isWorkingVerification, unverifiedRefusal } from "@cobblr/platform-contract/connection-verification";
import { isCapabilityId } from "@cobblr/platform-contract/connection-capability";
import { carriesCredentials, probeConnection, testStoredConnection } from "../platform/connection-probe.js";
import {
  addUserCredential,
  updateUserCredential,
  deleteUserCredential,
  storedUserCredentials,
  setMyConnectionOrder,
  listUserCredentials,
  listWorkspaceAiOffers,
  approveWorkspaceAiOffer,
  rejectWorkspaceAiOffer,
  setActiveWorkspaceAi,
  workspaceOwnerIds,
  type CredentialRoute,
} from "../platform/user-credentials.js";
import { invalidBodyMessage } from "@cobblr/platform-contract/invalid-body";
import { replayAccountWrite } from "../platform/request-replays.js";

export const connectionsRouter = Router();
export const workspaceAiSharesRouter = Router({ mergeParams: true });

const RouteMode = z.enum(["my-calls", "workspace-default"]);
const RouteScope = z.enum(["sole_member", "owner", "all_mine", "explicit"]);
const Route = z.object({ org_id: z.string().uuid(), mode: RouteMode });

/** A key that is recognisably another provider's is not tested, not saved and
 *  not sent, confirmed or not (#10071). */
function refusedAsAnothersKey(res: Response, providerId: string, credentials: Record<string, unknown>): boolean {
  const providers = connectionProviders.listProviders();
  const owner = anothersKey(providers, providerId, credentials);
  if (!owner) return false;
  res.status(409).json(anothersKeyRefusal(owner, providers.find((p) => p.id === providerId)?.label ?? providerId));
  return true;
}

const CreateBody = z.object({
  provider_id: z.string().min(1).max(80),
  label: z.string().max(160).optional(), // none-refused-ok: a column of this name is NOT NULL, so a null stays refused here
  credentials: z.record(z.unknown()).default({}),
  route_mode: RouteMode.optional(),
  route_scope: RouteScope.optional(),
  auto_enable_new: z.boolean().optional(),
  org_ids: z.array(z.string().uuid()).max(200).optional(),
  routes: z.array(Route).max(200).optional(),
  /** Save a key the probe rejected anyway, marked unverified. The person's
   *  say-so, never the default. */
  confirm_unverified: z.boolean().optional(),
});

const PatchBody = z.object({
  label: z.string().max(160).optional(), // none-refused-ok: a column of this name is NOT NULL, so a null stays refused here
  credentials: z.record(z.unknown()).optional(),
  route_mode: RouteMode.optional(),
  route_scope: RouteScope.optional(),
  auto_enable_new: z.boolean().optional(),
  org_ids: z.array(z.string().uuid()).max(200).optional(),
  routes: z.array(Route).max(200).optional(),
  confirm_unverified: z.boolean().optional(),
});

/** Every org id the user actually belongs to — guards explicit routing so you
 *  can't route a personal cred into a workspace you're not in. */
async function memberOrgIds(userId: string): Promise<Set<string>> {
  const rows = await meta
    .selectFrom("org_memberships")
    .select("org_id")
    .where("user_id", "=", userId)
    .execute();
  return new Set(rows.map((r) => r.org_id));
}

/** All org_ids referenced by a body's routing (routes preferred, else org_ids). */
function routedOrgIds(body: { routes?: CredentialRoute[]; org_ids?: string[] }): string[] {
  if (body.routes) return body.routes.map((r) => r.org_id);
  return body.org_ids ?? [];
}

/** Clear an owner's OLD, now-stale AI-share offer notifications for a workspace
 *  so only the current action item stands. A member who toggles Share off/on (or
 *  the owner who approves/declines) leaves behind identical "X offered to share
 *  their AI" bell rows that all look actionable — this marks the superseded ones
 *  read. Best-effort; never blocks the caller. */
async function supersedeShareOffers(ownerId: string, orgId: string): Promise<void> {
  await meta
    .updateTable("notifications")
    .set({ read_at: new Date() })
    .where("user_id", "=", ownerId)
    .where("org_id", "=", orgId)
    .where("event_type", "=", "platform.ai.share_offered")
    .where("read_at", "is", null)
    .execute()
    .catch(() => {});
}

/** Approve/decline resolves the offer for EVERY owner, not just the one who
 *  clicked — clear the stale action item for all of them (a co-owner shouldn't
 *  keep an unread "wants to share their AI" for an offer that's settled). */
async function supersedeShareOffersForAllOwners(orgId: string): Promise<void> {
  const owners = await workspaceOwnerIds(orgId).catch(() => [] as string[]);
  for (const o of owners) await supersedeShareOffers(o, orgId);
}

/** Raise each new AI-share offer as an approval request (#6911): the owners
 *  get one card, in the bell and the DM, whose Approve and Deny decide it in
 *  one tap. The offer email still goes (the bell is easy to miss and a shared
 *  AI powers nothing until it is approved), on its own, not as a second bell
 *  row. An offer already approved is not asked again, and one that cannot be
 *  raised as a request (an offerer who is a guest) is told the old way. */
async function notifyOwnersOfOffers(
  offererId: string,
  offererName: string,
  credentialId: string,
  routes: CredentialRoute[],
): Promise<void> {
  const shares = routes.filter((r) => r.mode === "workspace-default");
  for (const r of shares) {
    const owners = await workspaceOwnerIds(r.org_id);
    const nonSelf = owners.filter((o) => o !== offererId);
    if (nonSelf.length === 0) continue; // self-share needs no offer
    const offers = await listWorkspaceAiOffers(r.org_id);
    if (offers.some((o) => o.credential_id === credentialId && o.status === "approved")) continue;
    const org = await meta.selectFrom("orgs").select(["name"]).where("id", "=", r.org_id).executeTakeFirst();
    const wsName = org?.name ?? "your workspace";
    const configPath = "/configuration/ai";
    const configUrl = emailableUrl(configPath);
    const email = {
      subject: `${offererName} wants to share their AI with ${wsName}`,
      text:
        `${offererName} offered to share their AI connection with ${wsName} on ${productName()}.\n\n` +
        `Until you approve it, the workspace's Ask Cobb chat and other AI features stay off. ` +
        `${pointTo("Approve or decline it from the notification, or here", configUrl)}\n\n` +
        `(You can always change this later under Configuration → AI.)`,
    };
    const membership = await meta.selectFrom("org_memberships").select("role").where("org_id", "=", r.org_id).where("user_id", "=", offererId).executeTakeFirst();
    const asked = membership
      ? await createApprovalRequest({
          orgId: r.org_id,
          requesterId: offererId,
          requesterRole: membership.role,
          remedies: [{ kind: "ai-share", key: credentialId }],
          subject: "Use their AI connection for this workspace's Ask Cobb and AI features",
          resume: null,
          route: configPath,
        }).catch((err: unknown) => {
          console.error("[connections] an AI-share offer could not be raised as a request:", (err as Error).message);
          return null;
        })
      : null;
    for (const ownerId of nonSelf) {
      if (asked?.ok) {
        // The card is the request's; only a new one sends its email.
        if (!asked.existing) {
          await notifyAccount({ userId: ownerId, representativeOrgId: r.org_id, notificationType: "platform.ai.share_offered", only: ["email"], message: `${offererName} offered to share their AI with this workspace.`, link_url: configPath, email }).catch(() => {});
        }
        continue;
      }
      await supersedeShareOffers(ownerId, r.org_id);
      await notifyAccount({
        userId: ownerId,
        representativeOrgId: r.org_id,
        notificationType: "platform.ai.share_offered",
        message: `${offererName} offered to share their AI with this workspace. Review it under Configuration → AI.`,
        link_url: configPath,
        email,
      }).catch(() => {});
    }
  }
}

/** The approval request still waiting for this offer, if it was raised as one. */
async function pendingShareRequest(orgId: string, credentialId: string): Promise<string | null> {
  const row = await meta
    .selectFrom("approval_requests")
    .select("id")
    .where("org_id", "=", orgId)
    .where("dedupe_key", "=", `ai-share:${credentialId}`)
    .where("status", "=", "pending")
    .executeTakeFirst();
  return row?.id ?? null;
}

/** A share the member took back takes its request with it: the owner's card
 *  stops asking about an offer that no longer stands. */
async function withdrawSharesNoLongerOffered(offererId: string, credentialId: string, stillOfferedTo: ReadonlySet<string>): Promise<void> {
  const rows = await meta
    .selectFrom("approval_requests")
    .select(["id", "org_id"])
    .where("requester_id", "=", offererId)
    .where("dedupe_key", "=", `ai-share:${credentialId}`)
    .where("status", "=", "pending")
    .execute();
  for (const row of rows) if (!stillOfferedTo.has(row.org_id)) await withdrawApprovalRequest(row.id, offererId).catch(() => null);
}

/** Approve or decline an offer: through its request when it was raised as one
 *  (the card's own door, so the bell, the DM and this page cannot disagree),
 *  directly when it predates requests. */
async function decideShareOffer(orgId: string, deciderId: string, credentialId: string, decision: "approve" | "deny", makeActive: boolean): Promise<{ ok: true } | { ok: false; status: number; code: string; message: string }> {
  const requestId = await pendingShareRequest(orgId, credentialId);
  if (requestId) {
    const r = await decideApprovalRequest({ requestId, deciderId, decision });
    if (!r.ok) return { ok: false, status: r.status, code: r.code === "not_approver" ? "not_owner" : r.code, message: r.message };
    if (decision === "approve" && makeActive) await setActiveWorkspaceAi(deciderId, orgId, credentialId);
    return { ok: true };
  }
  const done = decision === "approve" ? await approveWorkspaceAiOffer(deciderId, orgId, credentialId, makeActive) : await rejectWorkspaceAiOffer(deciderId, orgId, credentialId);
  if (!done) return { ok: false, status: 403, code: "not_owner", message: decision === "approve" ? "Only the workspace owner can approve shared AI." : "Only the workspace owner can decline shared AI." };
  return { ok: true };
}

// The secret-free provider catalogue (same shape the per-workspace AI page uses)
// so the "add a personal connection" form can render the right credential fields.
//
// Every registered KIND, not only AI. Each item carries its kind so the page can
// group them; AI's entries additionally carry capabilities + models, which only
// the AI catalogue has, so they are merged in rather than flattened away.
connectionsRouter.get("/me/connections/catalogue", requireAuth, (_req, res) => {
  const ai = new Map(aiImpl.listProviders().map((p) => [p.id, p]));
  res.json({
    items: connectionProviders.listProviders().map((p) => ({ ...ai.get(p.id), ...p })),
  });
});

/** The workspace the person is testing from, as their page names it, if they belong to it: its bridge may be
 *  tried after their own (service-connections holds that to a workspace they run). */
async function testingWorkspace(req: Request): Promise<string | null> {
  const slug: unknown = (req.body as { testing_workspace?: unknown } | undefined)?.testing_workspace;
  if (typeof slug !== "string" || !slug) return null;
  const row = await meta
    .selectFrom("orgs")
    .innerJoin("org_memberships", "org_memberships.org_id", "orgs.id")
    .select("orgs.id")
    .where("orgs.slug", "=", slug)
    .where("org_memberships.user_id", "=", req.session!.id)
    .executeTakeFirst();
  return row?.id ?? null;
}

// Check credentials someone has just typed, WITHOUT saving them.
//
// The personal twin of the workspace route (core-ai providers /test-credentials).
// This page is where an individual user or a self-hoster adds their own key, so a
// capability that only reaches the workspace form is a capability most of them
// never see. That has already happened once here.
//
// Nothing is stored: the credentials live for the length of this request. The reply
// carries the provider's model list, because for an OpenAI-compatible provider
// "is this key good" IS a model-list request, and the list is what lets the form
// offer a dropdown instead of asking for an exact model name.
// REPLAY: probes a key and keeps nothing
connectionsRouter.post("/me/connections/test", requireAuth, async (req, res) => {
  const Body = z.object({
    provider_id: z.string().min(1).max(80),
    /** The kind, for a provider named by something no one registers (a
     *  service's manifest id). */
    kind: z.string().min(1).max(40).optional(), // none-refused-ok: a column of this name is NOT NULL, so a null stays refused here
    credentials: z.record(z.unknown()),
  });
  const parsed = Body.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: { code: "invalid_body", message: "provider_id + credentials required" } });
    return;
  }
  // The personal routing context, so a bridge-transit provider resolves to THIS
  // user's edge agent rather than failing for want of an org.
  const kind = parsed.data.kind ?? connectionProviders.getProvider(parsed.data.provider_id)?.kind ?? null;
  const result = await connectionProviders.testConnection(parsed.data.provider_id, kind, parsed.data.credentials, { userId: req.session!.id, orgId: await testingWorkspace(req) });
  res.json(kind === "ai-provider" ? connectionTestSaid(result, "form") : result);
});

// What a connection would be, before it is saved: a service's name, version
// and capabilities read from its manifest, or the field its manifest gets
// wrong. Nothing is stored. Only for a kind that prepares its connection.
// REPLAY: nothing is stored
connectionsRouter.post("/me/connections/preview", requireAuth, async (req, res, next) => {
  try {
    const Body = z.object({ provider_id: z.string().min(1).max(80), credentials: z.record(z.unknown()) });
    const parsed = Body.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: { code: "invalid_body", message: "provider_id + credentials required" } });
      return;
    }
    const provider = connectionProviders.getProvider(parsed.data.provider_id);
    if (!provider?.prepare) {
      res.status(400).json({ error: { code: "no_preview", message: "This kind of connection has nothing to read before it is saved." } });
      return;
    }
    const prepared = await provider.prepare(parsed.data.credentials, { userId: req.session!.id, orgId: await testingWorkspace(req) });
    if (!prepared.ok) {
      res.status(prepared.status).json({ error: { code: prepared.code, message: prepared.message, ...(prepared.details !== undefined ? { details: prepared.details } : {}) } });
      return;
    }
    res.json({ provider_id: prepared.providerId, label: prepared.label ?? null, preview: prepared.preview ?? null });
  } catch (err) {
    next(err);
  }
});

// Is MY personal edge agent connected right now? Drives the transit hint in
// the add-a-connection dialog (a bridge-transit provider routes through it).
connectionsRouter.get("/me/edge-agent", requireAuth, async (req, res) => {
  res.json({ connected: await platform().edge.hasChannel(req.session!.id) });
});

connectionsRouter.get("/me/connections", requireAuth, async (req, res, next) => {
  try {
    // The secrecy lookup spans every catalogue (see platform/connections.ts):
    // it decides which stored values may be echoed back to pre-fill the edit
    // form, and an unknown provider is treated as all-secret.
    res.json({
      items: await listUserCredentials(req.session!.id, connectionProviders.secretLookup()),
    });
  } catch (err) {
    next(err);
  }
});

connectionsRouter.post("/me/connections", requireAuth, replayAccountWrite, async (req, res, next) => {
  try {
    const parsed = CreateBody.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: { code: "invalid_body", message: invalidBodyMessage(parsed.error.issues), details: parsed.error.issues } });
      return;
    }
    const provider = connectionProviders.getProvider(parsed.data.provider_id);
    if (!provider) {
      res.status(400).json({ error: { code: "unknown_provider", message: "No such provider." } });
      return;
    }
    // A consent-screen provider has no typed grant: its own start route makes
    // the connection, and a row made here would hold no grant and sync nothing.
    if (provider.connect) {
      res.status(400).json({ error: { code: "connect_through_provider", message: `${provider.label} is connected from its Connect button, not a form.`, start: provider.connect.start } });
      return;
    }
    const routedOrgs = routedOrgIds(parsed.data);
    const workspaces = routedOrgs.length ? routedOrgs : [await testingWorkspace(req)];
    const refusal = workspaces.map((id) => connectionProviders.workspaceRefusal(parsed.data.provider_id, id)).find(Boolean);
    if (refusal) {
      res.status(403).json({ error: { code: "workspace_not_allowed", message: refusal } });
      return;
    }
    if (routedOrgs.length) {
      const mine = await memberOrgIds(req.session!.id);
      const bad = routedOrgs.filter((id) => !mine.has(id));
      if (bad.length) {
        res.status(403).json({ error: { code: "not_a_member", message: "Can only route to workspaces you belong to." } });
        return;
      }
    }
    // A kind that stores something other than what was typed (a service:
    // its manifest's own id, read from the address) makes it here, and a
    // manifest that does not validate stops the save naming the field.
    const prepared = provider.prepare ? await provider.prepare(parsed.data.credentials, { userId: req.session!.id, orgId: await testingWorkspace(req) }) : null;
    if (prepared && !prepared.ok) {
      res.status(prepared.status).json({ error: { code: prepared.code, message: prepared.message, ...(prepared.details !== undefined ? { details: prepared.details } : {}) } });
      return;
    }
    const providerId = prepared?.providerId ?? parsed.data.provider_id;
    const credentials = prepared?.credentials ?? parsed.data.credentials;
    // The key is tested before the connection is presented as ready. A
    // rejected key is not saved unless the person says so, and then it is
    // saved as unverified, not as ready.
    // Always probed, even with no key: a bridge has none and is still testable.
    if (refusedAsAnothersKey(res, providerId, credentials)) return;
    let verification = await probeConnection(providerId, provider.kind, credentials, req.session!.id, await testingWorkspace(req), undefined, "form");
    if (verification?.state === "invalid" && !parsed.data.confirm_unverified) {
      res.status(409).json(unverifiedRefusal(verification));
      return;
    }
    if (verification?.state === "invalid") verification = { ...verification, state: "unverified" };
    const { confirm_unverified: _c, ...input } = parsed.data;
    // The KIND comes from the provider, never from the body: it decides which
    // resolver will later find this credential, so letting a client name it
    // would let one connection answer for a service it is not.
    const id = await addUserCredential(req.session!.id, {
      ...input,
      provider_id: providerId,
      credentials,
      ...(!input.label?.trim() && prepared?.label ? { label: prepared.label } : {}),
      kind: provider.kind,
      ...(verification ? { verification } : {}),
    });
    if (prepared?.afterSave) await prepared.afterSave(id);
    if (parsed.data.routes?.length) {
      const me = await meta.selectFrom("users").select("display_name").where("id", "=", req.session!.id).executeTakeFirst();
      await notifyOwnersOfOffers(req.session!.id, me?.display_name ?? "A member", id, parsed.data.routes);
    }
    res.status(201).json({ id, ...(verification ? { verification } : {}) });
  } catch (err) {
    next(err);
  }
});

connectionsRouter.patch("/me/connections/:id", requireAuth, async (req, res, next) => {
  try {
    const id = req.params.id;
    if (!id) {
      res.status(400).json({ error: { code: "missing_id", message: "id required" } });
      return;
    }
    const parsed = PatchBody.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: { code: "invalid_body", message: invalidBodyMessage(parsed.error.issues), details: parsed.error.issues } });
      return;
    }
    const routedOrgs = routedOrgIds(parsed.data);
    if (routedOrgs.length) {
      const mine = await memberOrgIds(req.session!.id);
      const bad = routedOrgs.filter((o) => !mine.has(o));
      if (bad.length) {
        res.status(403).json({ error: { code: "not_a_member", message: "Can only route to workspaces you belong to." } });
        return;
      }
    }
    // A replacement key is probed with the stored values it merges over
    // (the form sends only what was re-typed), and a rejected one leaves the
    // working credential in place until the person confirms the swap.
    const stored = parsed.data.credentials !== undefined ? await storedUserCredentials(req.session!.id, id) : null;
    if (parsed.data.credentials !== undefined && !stored) {
      res.status(404).json({ error: { code: "not_found", message: "Connection not found." } });
      return;
    }
    // A kind that prepares its connection (a service re-reads its manifest at
    // the new address) does so on an edit of its credentials too, and an
    // address that now serves a different service is a different connection.
    const kindDef = stored ? connectionProviders.providerFor(stored.provider_id, stored.kind) : null;
    const merged = stored && parsed.data.credentials !== undefined ? { ...stored.credentials, ...parsed.data.credentials } : null;
    const prepared = merged && kindDef?.prepare ? await kindDef.prepare(merged, { userId: req.session!.id, orgId: await testingWorkspace(req), credentialId: id }) : null;
    if (prepared && !prepared.ok) {
      res.status(prepared.status).json({ error: { code: prepared.code, message: prepared.message, ...(prepared.details !== undefined ? { details: prepared.details } : {}) } });
      return;
    }
    if (prepared && stored && prepared.providerId !== stored.provider_id) {
      res.status(400).json({ error: { code: "different_service", message: `That address serves a different service (${prepared.providerId}). Add it as a new connection.` } });
      return;
    }
    // An edit re-probes only a key: a bridge's settings are no key, and a
    // bridge that is offline while its setting changes must not be refused
    // for it. Its Test button, and its return, re-check it.
    if (stored && parsed.data.credentials !== undefined && refusedAsAnothersKey(res, stored.provider_id, parsed.data.credentials)) return;
    let verification =
      stored && merged && carriesCredentials(merged) ? await probeConnection(stored.provider_id, stored.kind, prepared?.credentials ?? merged, req.session!.id, await testingWorkspace(req), id, "form") : null;
    // A rejected key is always refused until confirmed; an unsettled one only
    // when it would displace a key that VERIFIED. A row never verified takes
    // the new state as it is.
    const displacesWorking = isWorkingVerification(stored?.verification);
    if (verification && (verification.state === "invalid" || (!isWorkingVerification(verification) && displacesWorking)) && !parsed.data.confirm_unverified) {
      res.status(409).json(unverifiedRefusal(verification));
      return;
    }
    if (verification?.state === "invalid") verification = { ...verification, state: "unverified" };
    const { confirm_unverified: _c, ...patch } = parsed.data;
    const ok = await updateUserCredential(req.session!.id, id, { ...patch, ...(verification ? { verification } : {}) });
    if (!ok) {
      res.status(404).json({ error: { code: "not_found", message: "Connection not found." } });
      return;
    }
    if (prepared?.ok && prepared.afterSave) await prepared.afterSave(id);
    if (parsed.data.routes) {
      await withdrawSharesNoLongerOffered(req.session!.id, id, new Set(parsed.data.routes.filter((r) => r.mode === "workspace-default").map((r) => r.org_id)));
    }
    if (parsed.data.routes?.length) {
      const me = await meta.selectFrom("users").select("display_name").where("id", "=", req.session!.id).executeTakeFirst();
      await notifyOwnersOfOffers(req.session!.id, me?.display_name ?? "A member", id, parsed.data.routes);
    }
    if (verification) res.json({ verification });
    else res.status(204).end();
  } catch (err) {
    next(err);
  }
});

// The Test button: the same probe as a save, on the stored key nobody can
// read back, and the verdict replaces the row's verification. It always
// probes, key or no key: a bridge has none.
// REPLAY: probes the stored key; a repeat replaces the verdict with a fresh one
connectionsRouter.post("/me/connections/:id/test", requireAuth, async (req, res, next) => {
  try {
    const id = req.params.id;
    const verification = id ? await testStoredConnection(req.session!.id, id, await testingWorkspace(req)) : null;
    if (!verification) {
      res.status(404).json({ error: { code: "not_found", message: "Connection not found." } });
      return;
    }
    res.json({ verification });
  } catch (err) {
    next(err);
  }
});

connectionsRouter.delete("/me/connections/:id", requireAuth, async (req, res, next) => {
  try {
    const id = req.params.id;
    if (!id) {
      res.status(400).json({ error: { code: "missing_id", message: "id required" } });
      return;
    }
    // A grant is ended at its issuer before it is forgotten here, so a
    // Disconnect is a revoke and not a secret left live on the other side.
    const stored = await storedUserCredentials(req.session!.id, id);
    const provider = stored ? connectionProviders.providerFor(stored.provider_id, stored.kind) : null;
    if (stored && provider?.onDelete) {
      try {
        await provider.onDelete(stored.credentials);
      } catch (err) {
        console.warn(`[connections] ${provider.id} onDelete failed; deleting anyway:`, (err as Error).message);
      }
    }
    const ok = await deleteUserCredential(req.session!.id, id);
    if (ok) await withdrawSharesNoLongerOffered(req.session!.id, id, new Set());
    if (!ok) {
      res.status(404).json({ error: { code: "not_found", message: "Connection not found." } });
      return;
    }
    res.status(204).end();
  } catch (err) {
    next(err);
  }
});

// The ORDER of my connections in a workspace, first to last. Without it the
// answer was "whichever I edited last", which changed when I touched the OTHER
// one for an unrelated reason. `capability` narrows the order to one kind of
// work; omit it for the workspace's general order.
// REPLAY: sets the order; a repeat sets the same order
connectionsRouter.post("/me/connections/order", requireAuth, async (req, res, next) => {
  try {
    const body = z
      .object({
        org_id: z.string().uuid(),
        credential_ids: z.array(z.string().uuid()).max(20),
        capability: z.string().min(1).max(260).refine(isCapabilityId, "not a capability id").nullable().optional(),
      })
      .safeParse(req.body);
    if (!body.success) {
      res.status(400).json({ error: { code: "invalid_body", message: "org_id and credential_ids required" } });
      return;
    }
    const ok = await setMyConnectionOrder(
      req.session!.id,
      body.data.org_id,
      body.data.credential_ids,
      body.data.capability ?? null,
    );
    if (ok === "wrong_kind") {
      res.status(400).json({ error: { code: "wrong_kind", message: "That job is done by a different kind of connection: an AI job ranks AI connections, a service's job ranks services." } });
      return;
    }
    if (!ok) {
      res.status(404).json({ error: { code: "not_found", message: "That connection is not yours." } });
      return;
    }
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

// ─────────── Owner-side: review AI-share offers for a workspace ───────────
// Mounted at /orgs/:slug. requireAuth + withTenant resolve the workspace; the
// user-credentials helpers enforce that only the workspace OWNER can act.
const orgId = (req: { tenant?: { org: { id: string } } }): string =>
  (req as { tenant: { org: { id: string } } }).tenant.org.id;

workspaceAiSharesRouter.get("/ai-shares", requireAuth, withTenant, async (req, res, next) => {
  try {
    res.json({ items: await listWorkspaceAiOffers(orgId(req)) });
  } catch (err) {
    next(err);
  }
});

const ApproveBody = z.object({ active: z.boolean().optional() });
// AI-REACH: accepting, refusing or switching WHOSE AI powers this workspace. It is
// somebody's own account paying for the calls, offered deliberately and taken up
// deliberately; an assistant must not decide that, least of all about itself.
workspaceAiSharesRouter.post("/ai-shares/:credentialId/approve", requireAuth, withTenant, async (req, res, next) => {
  try {
    // ROLE: the owner, checked by approveWorkspaceAiOffer
    const parsed = ApproveBody.safeParse(req.body ?? {});
    const r = await decideShareOffer(orgId(req), req.session!.id, req.params.credentialId!, "approve", parsed.success ? parsed.data.active ?? false : false);
    if (!r.ok) {
      res.status(r.status).json({ error: { code: r.code, message: r.message } });
      return;
    }
    // Resolved — clear the offer notification so it stops reading as a to-do.
    await supersedeShareOffersForAllOwners(orgId(req));
    res.json({ items: await listWorkspaceAiOffers(orgId(req)) });
  } catch (err) {
    next(err);
  }
});

// AI-REACH: accepting, refusing or switching WHOSE AI powers this workspace. It is
// somebody's own account paying for the calls, offered deliberately and taken up
// deliberately; an assistant must not decide that, least of all about itself.
workspaceAiSharesRouter.post("/ai-shares/:credentialId/reject", requireAuth, withTenant, async (req, res, next) => {
  try {
    // ROLE: the owner, checked in the handler (not_owner)
    const r = await decideShareOffer(orgId(req), req.session!.id, req.params.credentialId!, "deny", false);
    if (!r.ok) {
      res.status(r.status).json({ error: { code: r.code, message: r.message } });
      return;
    }
    // Resolved — clear the offer notification so it stops reading as a to-do.
    await supersedeShareOffersForAllOwners(orgId(req));
    res.json({ items: await listWorkspaceAiOffers(orgId(req)) });
  } catch (err) {
    next(err);
  }
});

const ActiveBody = z.object({ credential_id: z.string().uuid().nullable() });
// AI-REACH: accepting, refusing or switching WHOSE AI powers this workspace. It is
// somebody's own account paying for the calls, offered deliberately and taken up
// deliberately; an assistant must not decide that, least of all about itself.
workspaceAiSharesRouter.post("/ai-shares/active", requireAuth, withTenant, async (req, res, next) => {
  try {
    // ROLE: the owner, checked in the handler (not_owner)
    const parsed = ActiveBody.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: { code: "invalid_body", message: "credential_id required (or null)." } });
      return;
    }
    const ok = await setActiveWorkspaceAi(req.session!.id, orgId(req), parsed.data.credential_id);
    if (!ok) {
      res.status(403).json({ error: { code: "not_owner", message: "Only the workspace owner can pick the workspace AI." } });
      return;
    }
    res.json({ items: await listWorkspaceAiOffers(orgId(req)) });
  } catch (err) {
    next(err);
  }
});
