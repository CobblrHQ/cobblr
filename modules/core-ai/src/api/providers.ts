// /api/v1/orgs/:slug/modules/core-ai/providers — CRUD over the
// per-workspace `core_ai_providers` table. Encrypts credentials at
// write time using the shared per-org master key.

import { Router, type Response } from "express";
import { requireAPerson } from "@cobblr/platform-contract/person-door";
import { z } from "zod";
import { sql } from "kysely";
import { platform } from "@cobblr/platform-contract";
import { roleSatisfies } from "@cobblr/platform-contract/org-roles";
import { isWorkingVerification, connectionDoubt, refusedByItsProvider, unverifiedRefusal, verificationFrom, verificationOf, type ConnectionVerification } from "@cobblr/platform-contract/connection-verification";
import { anothersKey, anothersKeyRefusal } from "@cobblr/platform-contract/ai-keys";
import { connectionTestSaid } from "@cobblr/platform-contract/ai-verify";
import { tenantDb, tenantContext } from "../db.js";
import { probeForSave } from "./probe.js";
import { asyncHandler, badBody, requireRole } from "./util.js";

export const providersRouter = Router({ mergeParams: true });

/** A key that is recognisably another provider's is not tested, not saved and
 *  not sent, confirmed or not (#10071). */
function refusedAsAnothersKey(res: Response, providerId: string, credentials: Record<string, unknown>): boolean {
  const owner = anothersKey(platform().ai.listProviders(), providerId, credentials);
  if (!owner) return false;
  res.status(409).json(anothersKeyRefusal(owner, platform().ai.getProvider(providerId)?.label ?? providerId));
  return true;
}

const canSwitch = (role: string): boolean => roleSatisfies(role as "owner", ["owner", "admin"]);

const verificationJson = (v: ConnectionVerification) => sql`${JSON.stringify(v)}::jsonb` as never;

const ProviderCreate = z.object({
  provider_id: z.string().min(1),
  label: z.string().min(1).max(120),
  credentials: z.record(z.unknown()),
  /** Omitted, an ADDITIONAL provider arrives off and the FIRST one arrives on
   *  (see the insert below). Pass it explicitly to switch the workspace's AI
   *  in the same call that adds it. */
  enabled: z.boolean().optional(),
  config: z.record(z.unknown()).optional(),
  monthly_budget_cents: z.number().int().positive().nullable().optional(),
  /** Save a key the probe rejected anyway, marked unverified. */
  confirm_unverified: z.boolean().optional(),
});

const ProviderUpdate = z.object({
  label: z.string().min(1).max(120).optional(), // none-refused-ok: a column of this name is NOT NULL, so a null stays refused here
  credentials: z.record(z.unknown()).optional(),
  config: z.record(z.unknown()).optional(),
  enabled: z.boolean().optional(),
  monthly_budget_cents: z.number().int().positive().nullable().optional(),
  confirm_unverified: z.boolean().optional(),
});

// Test credentials that have NOT been saved. The existing /:id/test needs a stored row,
// which forces save-then-test: a bad key gets persisted and only then reported, and the
// person is left with a broken connection to go and edit. This tests what is currently
// typed, so nothing wrong is ever written down.
//
// It also returns the provider's model list, because validating a key IS a model-list
// request for every OpenAI-compatible provider. That list is what lets the form offer a
// dropdown instead of asking someone to type an exact model name.
//
// Nothing is stored: the credentials live for the length of this request.
//
// AI-REACH: exempt credentials - it takes a raw API key, which the assistant must never handle
providersRouter.post(
  "/test-credentials",
  asyncHandler(async (req, res) => {
    if (!requireRole(req, res, "owner", "admin")) return;
    const Body = z.object({
      provider_id: z.string().min(1).max(80),
      credentials: z.record(z.unknown()),
    });
    const parsed = Body.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: { code: "invalid_body", message: "provider_id + credentials required" } });
      return;
    }
    const def = platform().ai.getProvider(parsed.data.provider_id);
    if (!def) {
      res.status(404).json({ error: { code: "not_found", message: "unknown provider" } });
      return;
    }
    if (!def.testConnection) {
      res.json({ ok: true, note: "provider has no test implementation; assumed ok" });
      return;
    }
    const ctx = tenantContext(req);
    // Same org injection as /:id/test, so a bridge-transit provider can derive its key.
    const result = await def.testConnection({ ...parsed.data.credentials, __org_id: ctx.org.id });
    res.json(connectionTestSaid(result, "form"));
  }),
);

providersRouter.get(
  "/catalogue",
  asyncHandler(async (_req, res) => {
    res.json({ items: platform().ai.listProviders() });
  }),
);

providersRouter.get(
  "/",
  asyncHandler(async (req, res) => {
    const db = tenantDb(req);
    const rows = await db
      .selectFrom("core_ai_providers")
      .select([
        "id",
        "provider_id",
        "label",
        "config",
        "enabled",
        "monthly_budget_cents",
        "verification",
        "created_at",
        "updated_at",
      ])
      .orderBy("created_at", "desc")
      .execute();
    // What each connection has cost this month, beside its budget: the same
    // sum the router reads before it sends a paid call (api ai-budget.ts).
    const monthStart = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), 1));
    const spent = await sql<{ provider_id: string; spent: string }>`select provider_id, coalesce(sum(cost_cents), 0)::text as spent from core_ai_calls where cached = false and invoked_at >= ${monthStart} group by provider_id`.execute(db);
    const spentBy = new Map(spent.rows.map((r) => [r.provider_id, Number(r.spent)]));
    res.json({ items: rows.map((r) => ({ ...r, spent_this_month_cents: spentBy.get(r.provider_id) ?? 0 })) });
  }),
);

// AI-REACH: exempt credentials: raw keys are the person's own input. Assistants propose public values through platform:add-ai-key and the owner supplies the key on its card.
providersRouter.post(
  "/",
  asyncHandler(async (req, res) => {
    if (!(await requireAPerson(req, res))) return;
    if (!requireRole(req, res, "owner", "admin")) return;
    const parsed = ProviderCreate.safeParse(req.body);
    if (!parsed.success) return badBody(res, parsed.error);
    const def = platform().ai.getProvider(parsed.data.provider_id);
    if (!def) {
      res.status(400).json({
        error: {
          code: "unknown_provider",
          message: `No provider with id ${parsed.data.provider_id}`,
        },
      });
      return;
    }
    const ctx = tenantContext(req);
    const refusal = def.workspaceRefusal?.(ctx.org.id);
    if (refusal) {
      res.status(403).json({ error: { code: "workspace_not_allowed", message: refusal } });
      return;
    }
    if (refusedAsAnothersKey(res, parsed.data.provider_id, parsed.data.credentials)) return;
    // The key is tested before the connection is presented as ready. A
    // rejected key is not saved unless the person says so, and then it is
    // saved as unverified rather than as ready.
    let verification = await probeForSave(parsed.data.provider_id, parsed.data.credentials, ctx.org.id);
    if (verification.state === "invalid" && !parsed.data.confirm_unverified) {
      res.status(409).json(unverifiedRefusal(verification));
      return;
    }
    if (verification.state === "invalid") verification = { ...verification, state: "unverified" };
    const enc = await platform().integrations.encryptCredentials(
      ctx.org.id,
      parsed.data.credentials,
    );
    const db = tenantDb(req);
    // An ADDITIONAL provider arrives OFF. The column defaults to enabled, which
    // is right for the first one — a workspace connecting its only AI wants it
    // on — and wrong for the second: adding a provider to a workspace that
    // already has a working one silently repointed every AI call to the new,
    // unproven credentials. Nobody asked for that, and nothing said it had
    // happened. (Found the honest way, 2026-08-26: registering a benchmark
    // provider on a shared rig took over the AI of another session's run
    // mid-capture.) An explicit `enabled: true` in the request still wins, so
    // a caller that MEANS to switch can say so.
    //
    // One that failed its test holds nobody's place: a wrong key saved "as
    // unverified" left the right one, added next, switched off, and Cobb said
    // there was no AI (#10072). So a new one that did better takes over, and
    // the answer names what it took over from. One that works stays.
    const active = await db
      .selectFrom("core_ai_providers")
      .select(["label", "verification"])
      .where("enabled", "=", true)
      .execute();
    const doubt = connectionDoubt(verification);
    const enabled = parsed.data.enabled ?? active.every((r) => connectionDoubt(verificationFrom(r.verification)) > doubt);
    const tookOverFrom = enabled ? active.filter((r) => connectionDoubt(verificationFrom(r.verification)) > doubt).map((r) => r.label) : [];
    const row = await db
      .insertInto("core_ai_providers")
      .values({
        provider_id: parsed.data.provider_id,
        label: parsed.data.label,
        enabled,
        credentials_enc: enc,
        config: sql`${JSON.stringify(parsed.data.config ?? {})}::jsonb` as never,
        monthly_budget_cents: parsed.data.monthly_budget_cents ?? null,
        verification: verificationJson(verification),
      })
      .returning([
        "id",
        "provider_id",
        "label",
        "config",
        "enabled",
        "monthly_budget_cents",
        "verification",
        "created_at",
        "updated_at",
      ])
      .executeTakeFirstOrThrow();
    // event-loss-ok: The saved configuration or record is authoritative; this optional change notice may be missed without losing the write.
    void platform().events.emit("core-ai.provider.created", {
      orgId: ctx.org.id,
      providerId: row.provider_id,
      rowId: row.id,
    });
    res.status(201).json({ ...row, ...(tookOverFrom.length ? { took_over_from: tookOverFrom } : {}) });
  }),
);

// AI-REACH: exempt credentials: raw replacement keys are the person's own input. Assistants propose the connection through platform:replace-ai-key.
providersRouter.patch(
  "/:id",
  asyncHandler(async (req, res) => {
    if (!(await requireAPerson(req, res))) return;
    if (!requireRole(req, res, "owner", "admin")) return;
    const parsed = ProviderUpdate.safeParse(req.body);
    if (!parsed.success) return badBody(res, parsed.error);
    const ctx = tenantContext(req);
    const id = req.params.id;
    if (!id) {
      res.status(400).json({ error: { code: "missing_id", message: "id required" } });
      return;
    }
    const db = tenantDb(req);
    const set: Record<string, unknown> = { updated_at: new Date() };
    if (parsed.data.label !== undefined) set.label = parsed.data.label;
    if (parsed.data.enabled !== undefined) set.enabled = parsed.data.enabled;
    if (parsed.data.config !== undefined) {
      set.config = sql`${JSON.stringify(parsed.data.config)}::jsonb` as never;
    }
    if (parsed.data.monthly_budget_cents !== undefined) {
      set.monthly_budget_cents = parsed.data.monthly_budget_cents;
    }
    if (parsed.data.credentials !== undefined) {
      // A replacement key is probed before it replaces anything: a rejected
      // one leaves the working credential in place until the person
      // confirms the swap, and then it is saved as unverified.
      const current = await db.selectFrom("core_ai_providers").select(["provider_id", "verification"]).where("id", "=", id).executeTakeFirst();
      if (!current) {
        res.status(404).json({ error: { code: "not_found", message: "provider not found" } });
        return;
      }
      if (refusedAsAnothersKey(res, current.provider_id, parsed.data.credentials)) return;
      let verification = await probeForSave(current.provider_id, parsed.data.credentials, ctx.org.id);
      // A rejected key is always refused until confirmed; an unsettled one only
      // when it would displace a key that VERIFIED (there is a working key to
      // protect). A row never verified takes the new state as it is.
      const displacesWorking = isWorkingVerification(current.verification as { state?: string } | null);
      if ((verification.state === "invalid" || (!isWorkingVerification(verification) && displacesWorking)) && !parsed.data.confirm_unverified) {
        res.status(409).json(unverifiedRefusal(verification));
        return;
      }
      if (verification.state === "invalid") verification = { ...verification, state: "unverified" };
      set.verification = verificationJson(verification);
      set.credentials_enc = await platform().integrations.encryptCredentials(
        ctx.org.id,
        parsed.data.credentials,
      );
    }
    const row = await db
      .updateTable("core_ai_providers")
      .set(set as never)
      .where("id", "=", id)
      .returning([
        "id",
        "provider_id",
        "label",
        "config",
        "enabled",
        "monthly_budget_cents",
        "verification",
        "created_at",
        "updated_at",
      ])
      .executeTakeFirst();
    if (!row) {
      res.status(404).json({ error: { code: "not_found", message: "provider not found" } });
      return;
    }
    // event-loss-ok: The saved configuration or record is authoritative; this optional change notice may be missed without losing the write.
    void platform().events.emit("core-ai.provider.updated", {
      orgId: ctx.org.id,
      providerId: row.provider_id,
      rowId: row.id,
    });
    res.json(row);
  }),
);

// AI-REACH: exempt credentials: only the person's own session removes a key. Assistants ask through platform:remove-ai-key and its approval card.
providersRouter.delete(
  "/:id",
  asyncHandler(async (req, res) => {
    if (!(await requireAPerson(req, res))) return;
    if (!requireRole(req, res, "owner", "admin")) return;
    const ctx = tenantContext(req);
    const id = req.params.id;
    if (!id) {
      res.status(400).json({ error: { code: "missing_id", message: "id required" } });
      return;
    }
    const db = tenantDb(req);
    const row = await db
      .deleteFrom("core_ai_providers")
      .where("id", "=", id)
      .returning(["id", "provider_id"])
      .executeTakeFirst();
    if (!row) {
      res.status(404).json({ error: { code: "not_found", message: "provider not found" } });
      return;
    }
    // event-loss-ok: The saved configuration or record is authoritative; this optional change notice may be missed without losing the write.
    void platform().events.emit("core-ai.provider.deleted", {
      orgId: ctx.org.id,
      providerId: row.provider_id,
      rowId: row.id,
    });
    res.status(204).end();
  }),
);

// AI-REACH: exempt — calls the provider with its stored credentials; see POST above
providersRouter.post(
  "/:id/test",
  asyncHandler(async (req, res) => {
    if (!requireRole(req, res, "owner", "admin", "member")) return;
    const ctx = tenantContext(req);
    const id = req.params.id;
    if (!id) {
      res.status(400).json({ error: { code: "missing_id", message: "id required" } });
      return;
    }
    const db = tenantDb(req);
    const row = await db
      .selectFrom("core_ai_providers")
      .select(["provider_id", "credentials_enc", "enabled", "verification"])
      .where("id", "=", id)
      .executeTakeFirst();
    if (!row) {
      res.status(404).json({ error: { code: "not_found", message: "provider not found" } });
      return;
    }
    const def = platform().ai.getProvider(row.provider_id);
    const creds = await platform().integrations.decryptCredentials(
      ctx.org.id,
      row.credentials_enc,
    );
    // Inject the org so a bridge-transit provider can derive its channel key
    // (testConnection gets credentials only — no invoke ctx). The verdict is
    // kept on the row: this is the Test button, and the row shows what it said.
    const probed = def?.testConnection
      ? await def.testConnection({ ...creds, __org_id: ctx.org.id }).catch(() => ({ ok: false, reason: "unknown" as const }))
      : { ok: true, note: "provider has no test implementation; assumed ok" };
    const result = connectionTestSaid({ provider: def?.label, ...probed }, "workspace");
    const verification = def?.testConnection ? verificationOf(result) : { state: "unverified" as const, at: new Date().toISOString(), message: "This provider has no way to be tested from here." };
    // One that had not yet passed, saved off behind a key its provider refused,
    // is the one to use as soon as it passes (#10072). One that passed before
    // and is off was switched off by somebody.
    let turnedOn = false;
    if (!row.enabled && isWorkingVerification(verification) && !isWorkingVerification(verificationFrom(row.verification)) && canSwitch(ctx.role)) {
      const on = await db.selectFrom("core_ai_providers").select(["verification"]).where("enabled", "=", true).execute();
      turnedOn = on.length > 0 && on.every((r) => refusedByItsProvider(verificationFrom(r.verification)));
    }
    await db
      .updateTable("core_ai_providers")
      .set({ verification: verificationJson(verification), updated_at: new Date(), ...(turnedOn ? { enabled: true } : {}) } as never)
      .where("id", "=", id)
      .execute();
    res.json({ ...result, verification, ...(turnedOn ? { turned_on: true } : {}) });
  }),
);
