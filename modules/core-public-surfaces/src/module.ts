// core-public-surfaces — token-gated, no-auth public read endpoints.
//
// The platform mounts a `/api/v1/public/:token` route that resolves
// the token to a tenant + surface and returns the configured data
// (today: a view's items, or a single entity). All projection goes
// through the kind's exposableFields, so the public response never
// leaks anything the kind hasn't declared as cross-module-readable.
//
// Storage split:
//   tenant DB                : surface configs (name, scope, theme)
//   cobblr_meta              : token → org_id → surface_id lookup
//
// Why split: the public URL is /public/:token with no slug, so the
// router needs to find the tenant in one query. Scanning every
// tenant DB for a matching token doesn't scale. The meta-side index
// is just denormalized for fast lookup; tenant side remains the
// source of truth.
//
// This module ALSO mounts the public route itself — that's why it
// needs a non-standard side-effecting api/index.ts that registers
// the public path with the platform's route table at boot.

import { defineModule } from "@cobblr/platform-contract";

export default defineModule({
  name: "core-public-surfaces",
  version: "0.7.1",
  displayName: "Public Surfaces",
  description:
    "Share a list or a single thing through a private link, without anyone needing an account.",
  icon: "globe",
  band: "stock",
  autoEnable: true, // ambient capability — on for every workspace

  schema: {
    tablePrefix: "core_public_surfaces_",
    migrationsDir: "./migrations",
  },

  api: () => import("./api/index.js"),

  dependencies: [],

  provides: { entityKinds: [] },

  exposes: {
    events: [
      "core-public-surfaces.surface.created",
      "core-public-surfaces.surface.updated",
      "core-public-surfaces.surface.revoked",
      "core-public-surfaces.surface.viewed",
    ],
    actions: [{
      // UI-SCREEN: /configuration/sharing
      id: "core-public-surfaces:review-fields",
      label: "Review public page fields",
      description: "List public pages, shared surfaces, the guest portal and calendar subscription, with field publication status. Use this before proposing publish-fields; it gives each target, page id, kind and field name. Reads settings only and never publishes.",
      examples: ["which fields are not on my public pages?"],
      icon: "globe", group: "share", scope: "workspace", changes: "workspace",
      // ADMIN-ONLY: disclosure settings are workspace governance.
      runBy: "admin", effect: "none", undoable: false,
      invokeHandler: "core-public-surfaces.review-fields",
      argsSchema: {},
    }, {
      // UI-SCREEN: /configuration/sharing
      id: "core-public-surfaces:publish-fields",
      label: "Publish fields on a public page",
      description: "Publish selected fields for a public page, shared surface, guest portal or calendar feed. This exposes data to people outside the workspace and always needs the person's confirmation. Use fields * for all current fields of the named kind. New fields added later stay private. Visibility rules still apply.",
      examples: ["publish Colour on the workshop page", "publish all current fields on this shared collection"],
      icon: "globe",
      group: "share",
      scope: "workspace",
      changes: "workspace",
      // ADMIN-ONLY: widening public disclosure is workspace governance.
      runBy: "admin",
      effect: "writes",
      undoable: false,
      invokeHandler: "core-public-surfaces.publish-fields",
      argsSchema: {
        target: { label: "pages, surfaces, portal or calendar", type: "text", required: true },
        page_id: { label: "Public page or surface id; use portal or calendar for workspace doors", type: "text", required: true },
        kind: { label: "Collection kind", type: "text", required: true },
        fields: { label: "Field names separated by commas, or * for all current fields", type: "text", required: true },
      },
    }],
  },

  subscribes: [],

  lifecycle: {
    onBoot: async () => {
      // Daily retention sweep for the view-log table, a pass on the
      // kernel's tenant walk. Idempotent.
      const { startRetentionWorker } = await import("./api/retention.js");
      await startRetentionWorker();
    },
  },
});
