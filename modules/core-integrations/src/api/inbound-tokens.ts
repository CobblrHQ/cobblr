// Inbound token CRUD. Each row gives one external sender a stable
// URL it can POST to. Tokens are mirrored into cobblr_meta's
// integration_inbound_token_lookup so the unauthenticated receiver
// can resolve (workspace, handler, token) in one query.

import { Router } from "express";
import { z } from "zod";
import { sql } from "kysely";
import { randomBytes } from "node:crypto";
import { platform } from "@cobblr/platform-contract";
import { tenantDb, tenantContext } from "../db.js";
import { asyncHandler, badBody, requireRole } from "./util.js";
import { answerIsNotKept } from "@cobblr/platform-contract/write-answers";

export const inboundTokensRouter = Router({ mergeParams: true });

const TokenCreate = z.object({
  connector_id: z.string().min(1),
  label: z.string().min(1).max(120),
  config: z.record(z.unknown()).optional(),
});

function newSlug(): string {
  return randomBytes(24).toString("base64url");
}

// AI-REACH: exempt — mints an inbound webhook token, a secret URL that lets an
// outside caller write into the workspace; the assistant never mints a secret
inboundTokensRouter.post(
  "/",
  asyncHandler(async (req, res) => {
    if (!requireRole(req, res, "owner", "admin")) return;
    const parsed = TokenCreate.safeParse(req.body);
    if (!parsed.success) return badBody(res, parsed.error);
    const ctx = tenantContext(req);
    const handler = platform().integrations.listInboundHandlers().find(
      (h) => h.id === parsed.data.connector_id,
    );
    if (!handler) {
      res.status(400).json({
        error: {
          code: "unknown_handler",
          message: `No inbound handler with id ${parsed.data.connector_id}`,
        },
      });
      return;
    }
    const token = newSlug();
    // The workspace's row and the server's lookup are two databases. The row
    // commits only after the lookup did: a lookup refused rolls the row back,
    // where it used to stand listed with a URL that answered 404 to every
    // delivery, which were lost without a word (#9071). A lookup left by a
    // crash before the row's commit names no row and resolves to nothing.
    const meta = platform().db.meta as unknown as {
      insertInto: (t: string) => {
        values: (v: Record<string, unknown>) => { execute: () => Promise<unknown> };
      };
    };
    const row = await tenantDb(req).transaction().execute(async (trx) => {
      const made = await trx
        .insertInto("core_integrations_inbound_tokens")
        .values({
          connector_id: parsed.data.connector_id,
          token,
          label: parsed.data.label,
          config: sql`${JSON.stringify(parsed.data.config ?? {})}::jsonb` as never,
        })
        .returning(["id", "connector_id", "token", "label", "config", "enabled", "created_at"])
        .executeTakeFirstOrThrow();
      // Mirror into cobblr_meta lookup so the unauthenticated receiver
      // can resolve without scanning every tenant DB.
      // SECOND-CONNECTION: The lookup writes the separate server pool, never this workspace pool; committing it first prevents publishing an unreachable token.
      await meta
        .insertInto("integration_inbound_token_lookup")
        .values({
          token,
          org_id: ctx.org.id,
          inbound_id: made.id,
          connector_id: parsed.data.connector_id,
          enabled: true,
        })
        .execute();
      return made;
    });
    // event-loss-ok: Connection state is stored and synchronization reads it; this optional connector notice neither schedules nor repeats an external invocation.
    void platform().events.emit("core-integrations.inbound.token.created", {
      orgId: ctx.org.id,
      tokenId: row.id,
      connectorId: row.connector_id,
    });
    answerIsNotKept(res);
    res.status(201).json(row);
  }),
);

inboundTokensRouter.get(
  "/",
  asyncHandler(async (req, res) => {
    // Rows include the token secret (selectAll) — owner/admin only,
    // never members/guests, matching the create/revoke/delete gates.
    if (!requireRole(req, res, "owner", "admin")) return;
    const db = tenantDb(req);
    const items = await db
      .selectFrom("core_integrations_inbound_tokens")
      .selectAll()
      .orderBy("created_at", "desc")
      .execute();
    res.json({ items });
  }),
);

// AI-REACH: exempt — revoking a webhook token cuts off an outside sender with
// no way back but minting a new secret, which the assistant never does
inboundTokensRouter.post(
  "/:id/revoke",
  asyncHandler(async (req, res) => {
    if (!requireRole(req, res, "owner", "admin")) return;
    const ctx = tenantContext(req);
    const id = req.params.id;
    if (!id) {
      res.status(400).json({ error: { code: "missing_id", message: "id required" } });
      return;
    }
    const db = tenantDb(req);
    const row = await db
      .updateTable("core_integrations_inbound_tokens")
      .set({ enabled: false })
      .where("id", "=", id)
      .returning(["id", "token", "connector_id"])
      .executeTakeFirst();
    if (!row) {
      res.status(404).json({ error: { code: "not_found", message: "token not found" } });
      return;
    }
    const meta = platform().db.meta as unknown as {
      updateTable: (t: string) => {
        set: (v: Record<string, unknown>) => {
          where: (col: string, op: string, val: unknown) => { execute: () => Promise<unknown> };
        };
      };
    };
    await meta
      .updateTable("integration_inbound_token_lookup")
      .set({ enabled: false })
      .where("token", "=", row.token)
      .execute();
    // event-loss-ok: Connection state is stored and synchronization reads it; this optional connector notice neither schedules nor repeats an external invocation.
    void platform().events.emit("core-integrations.inbound.token.revoked", {
      orgId: ctx.org.id,
      tokenId: id,
    });
    res.json(row);
  }),
);

// AI-REACH: exempt — deletes a webhook token and its secret URL for good; see
// revoke above
inboundTokensRouter.delete(
  "/:id",
  asyncHandler(async (req, res) => {
    if (!requireRole(req, res, "owner", "admin")) return;
    const id = req.params.id;
    if (!id) {
      res.status(400).json({ error: { code: "missing_id", message: "id required" } });
      return;
    }
    const db = tenantDb(req);
    const row = await db
      .deleteFrom("core_integrations_inbound_tokens")
      .where("id", "=", id)
      .returning(["id", "token"])
      .executeTakeFirst();
    if (!row) {
      res.status(404).json({ error: { code: "not_found", message: "token not found" } });
      return;
    }
    const meta = platform().db.meta as unknown as {
      deleteFrom: (t: string) => {
        where: (col: string, op: string, val: unknown) => { execute: () => Promise<unknown> };
      };
    };
    await meta
      .deleteFrom("integration_inbound_token_lookup")
      .where("token", "=", row.token)
      .execute();
    res.status(204).end();
  }),
);

inboundTokensRouter.get(
  "/handlers",
  asyncHandler(async (_req, res) => {
    res.json({ items: platform().integrations.listInboundHandlers() });
  }),
);
