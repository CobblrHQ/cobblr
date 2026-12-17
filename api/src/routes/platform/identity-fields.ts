import { Router } from "express";
import { identityDependents, identityFieldsOf, identityProblems } from "@cobblr/platform-contract/identity-fields";
import { requireAuth } from "../../auth/middleware.js";
import { withTenant } from "../../middleware/tenant.js";
import { baseKindOf } from "../../platform/entities.js";

export const identityFieldsRouter = Router({ mergeParams: true });

// Which of a kind's fields are identity fields (other things find the record by
// them), so a page keeps them locked until a person unlocks one
// (@cobblr/platform-contract/identity-fields). `kind` may be an instance kind.
// AI-REACH: exempt — a read a record page makes to draw its fields locked; the assistant's own edit is never blocked and its answer names what it broke (identity_changes)
identityFieldsRouter.get(
  "/:slug/identity-fields",
  requireAuth,
  withTenant,
  async (req, res, next) => {
    try {
      const kind = typeof req.query.kind === "string" ? req.query.kind : "";
      if (!kind) { res.status(400).json({ error: { code: "invalid_query", message: "Say which kind (kind)." } }); return; }
      res.json({ kind, fields: identityFieldsOf(await baseKindOf(req.tenant!.org.id, kind)) });
    } catch (err) {
      next(err);
    }
  },
);

// What holds a record by the value an identity field has now ("P1P 2's Bambu
// link uses this serial"), asked before a person confirms changing it.
// AI-REACH: exempt — a read a record page makes to draw its fields locked; the assistant's own edit is never blocked and its answer names what it broke (identity_changes)
identityFieldsRouter.get(
  "/:slug/identity-fields/dependents",
  requireAuth,
  withTenant,
  async (req, res, next) => {
    try {
      const q = (k: string) => (typeof req.query[k] === "string" ? (req.query[k] as string) : "");
      if (!q("kind") || !q("id") || !q("field")) { res.status(400).json({ error: { code: "invalid_query", message: "Say the record and the field (kind, id, field, value)." } }); return; }
      const orgId = req.tenant!.org.id;
      const kind = await baseKindOf(orgId, q("kind"));
      const links = identityFieldsOf(kind).includes(q("field")) ? await identityDependents({ orgId, kind, recordId: q("id"), field: q("field"), value: q("value") }) : [];
      res.json({ links });
    } catch (err) {
      next(err);
    }
  },
);

// What is wrong with a record's identity now (its serial no longer matches the
// printer it is linked to), drawn on the record so it is never silent.
// AI-REACH: exempt — a read a record page makes to draw its fields locked; the assistant's own edit is never blocked and its answer names what it broke (identity_changes)
identityFieldsRouter.get(
  "/:slug/identity-fields/problems",
  requireAuth,
  withTenant,
  async (req, res, next) => {
    try {
      const q = (k: string) => (typeof req.query[k] === "string" ? (req.query[k] as string) : "");
      if (!q("kind") || !q("id")) { res.status(400).json({ error: { code: "invalid_query", message: "Say the record (kind, id)." } }); return; }
      const orgId = req.tenant!.org.id;
      res.json({ problems: await identityProblems({ orgId, kind: await baseKindOf(orgId, q("kind")), recordId: q("id") }) });
    } catch (err) {
      next(err);
    }
  },
);
