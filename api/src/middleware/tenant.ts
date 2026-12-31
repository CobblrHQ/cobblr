import { guardViewer } from "../auth/viewer.js";
// Tenant routing middleware. Composes after requireAuth — looks up
// the org by slug (from path param or header), verifies the session
// user is a member, attaches { org, role, db } to the request.
//
// Modules will compose this onto their own routers in later phases.

import { guestMayReadRecord } from "../platform/entities.js";
import { describeGuestWrite } from "../platform/approvals.js";
import { guestMayRead, guestMayWrite, guestRouteKey, portalShares } from "../auth/guest-reads.js";
import { isStationQrScope, isStationScope } from "../auth/scopes.js";
import { holdForAPerson, workspacePath } from "../platform/ai-held-changes.js";
import { replayOrRecord } from "../platform/request-replays.js";
import { screenMaySeePicture } from "../platform/app-screens.js";
import { roleSatisfies } from "@cobblr/platform-contract/org-roles";
import { GATE_PROBE_HEADER, runInGateProbe, settleGateProbe, takeGateProbe } from "../lib/gate-probe.js";
import { deleteRefusal, kindOfDeletePath } from "../platform/kind-delete.js";
import { sandboxIsOver, trialIsOver } from "../platform/sandbox-over.js";
import { sandboxEnabled } from "../platform/try-sandbox.js";
import type { NextFunction, Request, Response } from "express";
import type { Kysely } from "kysely";
import { sql } from "kysely";
import { meta } from "../db/meta.js";
import { getTenantDb, notePersonServed, tenantOpenWait } from "../db/tenant.js";
import { readyOrAnsweredUpdating } from "./workspace-updating.js";
import { answerTenantTeardown } from "./tenant-errors.js";
import { verifyImpersonation } from "../auth/jwt.js";
import { currentActor, currentBecause, permissionsAre, perRequest, runBecause } from "../lib/request-context.js";
import { noteActiveDay } from "../platform/product-events.js";
import type { OrgRole } from "../db/schema.js";
import { servedShapeVersion, WORKSPACE_SHAPE_HEADER } from "../platform/workspace-shape.js";
import type { TenantDB } from "../db/tenant-schema.js";
import { noteNamedRecords, noteReader } from "../platform/record-access.js";
import { withholdHiddenRecords } from "../platform/record-access-response.js";

export interface RequestTenant {
  org: {
    id: string;
    name: string;
    slug: string;
  };
  role: OrgRole;
  db: Kysely<TenantDB>;
}

/** A verified support grant: the operator remains the audit actor, while
 *  req.session and req.tenant.role describe the viewed member. */
export interface RequestImpersonation {
  operatorId: string;
  targetId: string;
  orgId: string;
  sessionId: string;
  mode: "read" | "write";
}

declare module "express-serve-static-core" {
  interface Request {
    tenant?: RequestTenant;
    impersonation?: RequestImpersonation;
  }
}

const READ_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/** Does a support ("View as") session refuse this request?
 *
 *  Exported so the promise can be tested directly. The guarantee is not "the
 *  console hides the buttons" - it is that an operator looking at someone
 *  else's workspace CANNOT change it unless write mode was deliberately armed.
 *  A regression here is silent: reads keep working, and the first sign is an
 *  edit nobody made appearing in a stranger's data.
 *
 *  Kept as a pure decision rather than an inline condition so the read set can
 *  be pinned by name. Widening READ_METHODS is the realistic way this breaks -
 *  PATCH looks harmless in a list of verbs until it is the one deleting rows.
 */
export function supportSessionRefuses(method: string, mode: string): boolean {
  return !READ_METHODS.has(method) && mode !== "write";
}

/** True when a workspace request must be refused because the user still
 *  carries a temp/admin-set password (audit L-MUSTRESET). Reads (GET/HEAD)
 *  pass so the reset page can still load its data; every mutation is blocked
 *  until the reset completes. The reset flow itself never hits this: both
 *  POST /me/password and /auth/password/reset are meta-level routes that do
 *  not go through withTenant. A station's token (#8845) is not that
 *  password: the screen an owner or admin approved vouches for whoever taps
 *  their name, so a member added with a temporary password works at it on
 *  their first day. Pure so it's unit-testable without a DB. */
export function blocksForPasswordReset(mustReset: boolean, method: string, tokenScopes: string[] | null = null): boolean {
  if (!mustReset) return false;
  if (tokenScopes?.some((k) => isStationScope(k) || isStationQrScope(k))) return false;
  const m = method.toUpperCase();
  return m !== "GET" && m !== "HEAD";
}

/** Reads org slug from `req.params.slug` (route param) or the
 *  `X-Org-Slug` header. Returns 400 if neither is present. */
function resolveSlug(req: Request): string | null {
  const fromParam = req.params.slug;
  if (typeof fromParam === "string" && fromParam.length > 0) return fromParam;
  const fromHeader = req.header("X-Org-Slug");
  if (fromHeader && fromHeader.length > 0) return fromHeader;
  return null;
}

/** What a person hears about a workspace whose database was never made. */
export const UNPROVISIONED_MESSAGE = "This workspace is not set up yet. Finish setting it up from its page.";

export async function withTenant(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  if (!req.session) {
    res.status(401).json({ error: { code: "unauthenticated", message: "Auth required" } });
    return;
  }
  // Forced password reset is enforced HERE, not just by the client redirect:
  // a user on a temp password can read (so the shell/reset page loads) but
  // cannot mutate workspace data until they set their own password.
  if (blocksForPasswordReset(req.session.must_reset_password, req.method, req.session.token_scopes)) {
    res.status(403).json({
      error: { code: "must_reset_password", message: "Reset your password before continuing." },
    });
    return;
  }
  const slug = resolveSlug(req);
  if (!slug) {
    res
      .status(400)
      .json({ error: { code: "missing_org", message: "Org slug required (path param or X-Org-Slug header)" } });
    return;
  }

  // Operator impersonation: a valid X-Impersonation token resolves the tenant as
  // the TARGET member (their role/grants/field-scopes), read-only unless write mode is armed. The operator remains the request's audit actor.
  const impToken = req.header("X-Impersonation");
  if (impToken) {
    await resolveImpersonatedTenant(req, res, next, slug, impToken);
    return;
  }

  // Once per page: a read the page is made of asks again (#9024).
  const sessionId = req.session.id;
  // A wall screen is no member. It stands while the owner who approved it
  // still owns the workspace, and reads as a member would (#10295).
  const screen = req.session.app_screen ?? null;
  const found = await perRequest(`tenant:${sessionId}:${slug}`, () => meta
    .selectFrom("org_memberships as m")
    .innerJoin("orgs as o", "o.id", "m.org_id")
    .select([
      "o.id as org_id",
      "o.name as org_name",
      "o.slug as org_slug",
      "o.db_credentials_encrypted",
      "o.plan",
      "o.sandbox",
      "o.trial_expires_at",
      "o.shape_version",
      "o.portal_config",
      "o.viewer_money",
      "o.viewer_personal",
      "o.dropping_at",
      "o.record_access_on", "o.private_lists_on",
      "m.role",
    ])
    .where("m.user_id", "=", screen ? screen.approved_by : sessionId)
    .where("o.slug", "=", slug)
    .executeTakeFirst());
  if (screen && !roleSatisfies(found?.role, ["owner"])) {
    res.status(401).json({ error: { code: "app_screen_removed", message: "This screen was removed. Pair it again to use it." } });
    return;
  }
  const row = screen && found ? { ...found, role: "member" as const } : found;

  if (!row) {
    res.status(404).json({ error: { code: "org_not_found", message: "Org not found" } });
    return;
  }
  // A delete has begun, here or in another api, and may have died after the
  // database went: the deletion reaper finishes it (#9071). Until then it is
  // being deleted, never a server error on every page.
  if (row.dropping_at) {
    res.status(409).json({ error: { code: "workspace_deleting", message: "This workspace is being deleted." } });
    return;
  }
  // A no-account sandbox past its hour is over, whether or not the reaper has
  // swept it yet (it runs every few minutes). Until this check, the session
  // kept working for that whole window: the page showed "your hour is up, this
  // sandbox was deleted" over a dashboard that still answered, the visitor
  // could keep adding things to a database about to be dropped, and once it
  // WAS dropped every read failed in a different way. One answer, from here on
  // every tenant route: 410, with the code the web turns into the ending.
  if (sandboxIsOver(row)) {
    res.status(410).json({
      error: { code: "sandbox_expired", message: "This sandbox's hour is up." },
    });
    return;
  }
  // A kept trial past the length the person chose, on the box that hands out
  // sandboxes only (#3254). Its own code: the web draws a different ending.
  if (sandboxEnabled() && trialIsOver(row)) {
    res.status(410).json({
      error: { code: "trial_expired", message: "This trial has ended." },
    });
    return;
  }
  // Operator-disabled workspace: every tenant-scoped call is refused (the
  // console's disable toggle is only honest because of this check). The
  // meta-level session/login still works — the user sees a clear error
  // instead of a silent void, and re-enabling restores everything.
  if (row.plan === "disabled") {
    res.status(403).json({
      error: {
        code: "workspace_disabled",
        message: "This workspace has been disabled by the platform operator.",
      },
    });
    return;
  }
  if (!row.db_credentials_encrypted) {
    // A workspace whose database was never made: signup no longer answers 201
    // for one (provisionWholeOrRemove), so this is one left by older code or a
    // process that died mid-signup. The app shows "not set up yet" with a
    // button to finish it (POST /orgs/:slug/finish-setup), and the boot heal
    // finishes it too. Named in the log so a bare 503 points straight at it.
    console.warn(
      `[tenant] 503 tenant_unprovisioned: org ${row.org_id} (${slug}) has NULL db_credentials_encrypted`,
    );
    res.status(503).json({
      error: {
        code: "tenant_unprovisioned",
        message: UNPROVISIONED_MESSAGE,
      },
    });
    return;
  }

  noteReader(row.org_id, row.record_access_on, { userId: sessionId, role: row.role, outside: !!req.session.share_view, privateLists: row.private_lists_on });
  if (!(await readyOrAnsweredUpdating(tenantOpenWait(row.org_id), res))) return;
  try {
    if (row.role === "viewer" && !guardViewer(req, res, row)) return;
    const db = await getTenantDb(row.org_id);
    notePersonServed(row.org_id);
    if (row.role === "guest" && !(await guestMayPass(req, res, row, slug, db))) return;
    if (screen && !(await screenMaySeePicture({ orgId: row.org_id, appSlug: screen.app_slug, codeRuns: screen.code_runs, originalUrl: req.originalUrl, attachedTo: (fileId) => pictureOf(db, fileId) }))) {
      res.status(403).json({ error: { code: "app_screen_out_of_scope", message: "This screen shows one app and reads only what that app reads." } });
      return;
    }
    serveShapeVersion(res, row.org_id, row.shape_version);
    req.tenant = {
      org: { id: row.org_id, name: row.org_name, slug: row.org_slug },
      role: row.role,
      db,
    };
    const { protectSecretResponses } = await import("../platform/secret-field-responses.js");
    await protectSecretResponses(req, res, next);
    if (row.record_access_on) {
      noteNamedRecords(req.originalUrl, req.body);
      if (await withholdHiddenRecords(req, res)) return;
    }
    // A person touching their workspace today is the retention fact the
    // activation funnel is built on. Sessions only: an API token is an
    // integration or an edge device polling, not someone coming back.
    if (currentActor()?.authMethod === "session") noteActiveDay(row.org_id, req.session.id);
    // A record's delete is its kind's own rule (kind-delete.ts), asked here
    // before anything is held or run, so an assistant never asks a person to
    // confirm a delete their role cannot make (#7909).
    if (req.method === "DELETE") {
      const rel = workspacePath(req.originalUrl, row.org_slug);
      const hit = rel ? await kindOfDeletePath(row.org_id, rel) : null;
      const refused = hit ? await deleteRefusal({ orgId: row.org_id, userId: req.session.id, role: row.role }, hit.kind) : null;
      if (refused) {
        res.status(403).json({ error: refused });
        return;
      }
    }
    // An assistant's delete waits for its person (ai-held-changes.ts). Here,
    // because every workspace route passes this door.
    if (req.method === "DELETE" && req.session.ai_door) {
      await holdForAPerson(req, res);
      return;
    }
    // A write sent again with its Idempotency-Key is answered as the first
    // was, and runs nothing more (request-replays.ts, #7923). Answers are kept
    // per person, and a screen is nobody: its presses are single use instead.
    if (!screen && await replayOrRecord(req, res, next, row.org_id, req.session.id)) return;
    // The hold's question to the route: does this person get past its gate?
    // The rest of the request runs inside the probe, which stops it there.
    const probe = takeGateProbe(req.get(GATE_PROBE_HEADER));
    if (probe) {
      // capability-except code:release-before-answer: settles a gate probe after the answer; it releases no claim and its updateTable is another route's
      res.on("finish", () => settleGateProbe(probe));
      runInGateProbe(probe, next);
      return;
    }
    const cause = currentBecause();
    if (cause) runBecause(cause, next, row.org_id);
    else next();
  } catch (err) {
    if (await answerTenantTeardown(err, row.org_id, res)) return;
    res.status(500).json({
      error: { code: "tenant_unavailable", message: (err as Error).message },
    });
  }
}

/** The records a picture belongs to; none for a file that is not a picture. */
async function pictureOf(db: Awaited<ReturnType<typeof getTenantDb>>, fileId: string): Promise<Array<{ kind: string; id: string }>> {
  const { rows } = await sql<{ kind: string; id: string }>`
    select a.source_module || ':' || a.source_type as kind, a.source_id::text as id
    from core_files_attachments a join core_files_files f on f.id = a.file_id
    where f.id::text = ${fileId.toLowerCase()} and f.deleted_at is null and f.mime_type like 'image/%'`.execute(db);
  return rows;
}

/** What a guest may reach, asked the same way whoever makes the request: the
 *  guest, or an operator viewing as them. Answers the refusal itself. */
async function guestMayPass(
  req: Request,
  res: Response,
  row: { org_id: string; portal_config: Parameters<typeof portalShares>[0] },
  slug: string,
  db: Awaited<ReturnType<typeof getTenantDb>>,
): Promise<boolean> {
  // A guest reads what the workspace shares in its portal, not the
  // workspace itself, and changes only what auth/guest-reads.ts names.
  const readOnly = req.method === "GET" || req.method === "HEAD" || req.method === "OPTIONS";
  if (!readOnly) {
    const key = guestRouteKey(req.baseUrl, req.route?.path as string | undefined, req.path, slug);
    if (!guestMayWrite(req.method, key)) {
      res.status(403).json({
        error: {
          code: "guest_read_only",
          message: "A guest can look at what this workspace shares, and ask for more, but cannot change it.",
          blocked: await describeGuestWrite(row.org_id, permissionsAre(row.org_id, req.session!.id)),
        },
      });
      return false;
    }
  }
  if (readOnly) {
    let shared: Promise<{ views: Set<string>; kinds: Set<string> }> | null = null;
    const shares = () => (shared ??= portalShares(row.portal_config, db as unknown as Kysely<unknown>));
    const fileKinds = async (fileId: string) => {
      const { rows } = await sql<{ k: string; source_id: string }>`select source_module || ':' || source_type as k, source_id from core_files_attachments where file_id::text = ${fileId}`
        .execute(db)
        .catch(() => ({ rows: [] as { k: string; source_id: string }[] }));
      const visible = [];
      for (const r of rows) if (await guestMayReadRecord(row.org_id, r.k, r.source_id)) visible.push(r.k);
      return visible;
    };
    const key = guestRouteKey(req.baseUrl, req.route?.path as string | undefined, req.path, slug);
    if (!(await guestMayRead(key, req.route ? (req.params as Record<string, string>) : {}, shares, fileKinds))) {
      res.status(403).json({
        error: { code: "guest_not_shared", message: "A guest sees what this workspace shares in its portal, and this is not part of it." },
      });
      return false;
    }
  }
  if (req.method === "GET" || req.method === "HEAD") {
    const match = /\/entities\/([^/]+)\/([^/]+)(?:\/|$)/.exec(req.originalUrl.split("?")[0]!);
    if (match && match[2] !== "export.csv" && !(await guestMayReadRecord(row.org_id, decodeURIComponent(match[1]!), decodeURIComponent(match[2]!)))) {
      res.status(404).json({ error: { code: "not_found", message: "That record is not here." } });
      return false;
    }
  }
  return true;
}

/** Resolve the viewed membership while keeping the operator's audit identity
 *  and refusing mutations unless write mode was deliberately armed. */
async function resolveImpersonatedTenant(
  req: Request,
  res: Response,
  next: NextFunction,
  slug: string,
  token: string,
): Promise<void> {
  let claims;
  try {
    claims = await verifyImpersonation(token);
  } catch {
    res.status(401).json({ error: { code: "impersonation_expired", message: "Impersonation session expired or invalid." } });
    return;
  }
  // The token must belong to the operator making the call (their Bearer session).
  if (!req.session || claims.sub !== (req.impersonation?.operatorId ?? req.session.id)) {
    res.status(403).json({ error: { code: "impersonation_mismatch", message: "Impersonation token does not match the authenticated operator." } });
    return;
  }
  // Re-check platform-admin on THIS request, not just at mint time. is_platform_admin
  // is recomputed from SUPERADMIN_EMAILS every request, so an operator removed from
  // that list stops impersonating immediately rather than riding an outstanding
  // token for up to its 60-minute TTL (audit L-IMPADMIN).
  if (!req.session.is_platform_admin && !req.impersonation) {
    res.status(403).json({ error: { code: "impersonation_revoked", message: "Operator is no longer a platform admin." } });
    return;
  }
  const sess = await meta
    .selectFrom("impersonation_sessions")
    .select(["id", "org_id", "mode", "ended_at", "expires_at"])
    .where("id", "=", claims.sid)
    .executeTakeFirst();
  if (!sess || sess.ended_at || new Date(sess.expires_at).getTime() <= Date.now()) {
    res.status(401).json({ error: { code: "impersonation_expired", message: "Impersonation session has ended or expired." } });
    return;
  }
  // Resolve the org by slug + the TARGET member's role in it.
  const row = await meta
    .selectFrom("org_memberships as m")
    .innerJoin("orgs as o", "o.id", "m.org_id")
    .select(["o.id as org_id", "o.name as org_name", "o.slug as org_slug", "o.db_credentials_encrypted", "o.plan", "o.portal_config", "o.shape_version", "o.viewer_money", "o.viewer_personal", "o.record_access_on", "o.private_lists_on", "m.role"])
    .where("m.user_id", "=", claims.act)
    .where("o.slug", "=", slug)
    .executeTakeFirst();
  if (!row) {
    res.status(404).json({ error: { code: "org_not_found", message: "Org not found, or the target is not a member." } });
    return;
  }
  // Token org claim + session row must match the resolved workspace.
  if (row.org_id !== claims.org || row.org_id !== sess.org_id) {
    res.status(403).json({ error: { code: "impersonation_scope", message: "Impersonation token is scoped to a different workspace." } });
    return;
  }
  if (row.plan === "disabled") {
    res.status(403).json({ error: { code: "workspace_disabled", message: "This workspace has been disabled by the platform operator." } });
    return;
  }
  if (!row.db_credentials_encrypted) {
    res.status(503).json({ error: { code: "tenant_unprovisioned", message: UNPROVISIONED_MESSAGE } });
    return;
  }
  // Read-only enforcement, server-side, before any handler: a mutating method
  // under a non-write session is refused. Buttons hidden in the UI are courtesy;
  // THIS is the guarantee.
  if (supportSessionRefuses(req.method, sess.mode)) {
    res.status(403).json({ error: { code: "impersonation_read_only", message: "This is a read-only support session. Enable editing to make changes." } });
    return;
  }
  // Authentication has already counted a verified account or workspace read.
  if (req.impersonation?.sessionId !== sess.id) void meta
    .updateTable("impersonation_sessions")
    .set({ request_count: sql`request_count + 1` })
    .where("id", "=", sess.id)
    .execute()
    .catch(() => {});
  noteReader(row.org_id, row.record_access_on, { userId: claims.act, role: row.role, privateLists: row.private_lists_on });
  if (!(await readyOrAnsweredUpdating(tenantOpenWait(row.org_id), res))) return;
  try {
    if (row.role === "viewer" && !guardViewer(req, res, row)) return;
    const db = await getTenantDb(row.org_id);
    notePersonServed(row.org_id);
    if (row.role === "guest" && !(await guestMayPass(req, res, row, slug, db))) return;
    serveShapeVersion(res, row.org_id, row.shape_version);
    req.tenant = { org: { id: row.org_id, name: row.org_name, slug: row.org_slug }, role: row.role, db };
    req.impersonation = { operatorId: claims.sub, targetId: claims.act, orgId: claims.org, sessionId: sess.id, mode: sess.mode };
    const { protectSecretResponses } = await import("../platform/secret-field-responses.js");
    await protectSecretResponses(req, res, next);
    if (row.record_access_on) {
      noteNamedRecords(req.originalUrl, req.body);
      if (await withholdHiddenRecords(req, res)) return;
    }
    const cause = currentBecause();
    if (cause) runBecause(cause, next, row.org_id);
    else next();
  } catch (err) {
    if (await answerTenantTeardown(err, row.org_id, res)) return;
    res.status(500).json({ error: { code: "tenant_unavailable", message: (err as Error).message } });
  }
}

/** Stamp the workspace's shape version on the response as its head is written,
 *  not now: the handler may change the shape (an install, often in a nested
 *  request) before it answers, and the answer must carry the version after
 *  that (platform/workspace-shape.ts). */
function serveShapeVersion(res: Response, orgId: string, readAtStart: number): void {
  const writeHead = res.writeHead;
  res.writeHead = function (this: Response, ...args: unknown[]) {
    if (!this.headersSent) this.setHeader(WORKSPACE_SHAPE_HEADER, String(servedShapeVersion(orgId, readAtStart)));
    return (writeHead as (...a: unknown[]) => Response).apply(this, args);
  } as typeof res.writeHead;
}
