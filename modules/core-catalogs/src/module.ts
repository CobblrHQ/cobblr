// core-catalogs — reference datasets imported into the workspace.
//
// The user's own entities (parts, machines, assets) can MATCH a row
// in a catalog via core's entity_pairings table with
// relationship_kind='matches'. Once matched, the catalog's payload
// (name, photo, dimensions, year, set membership, etc.) is available
// everywhere the user's entity is rendered.
//
// Stock band — workspaces that don't import external datasets don't
// pay the cost. Specific data sources (Rebrickable, Open Library,
// Open Food Facts, Discogs) become small modules that register a
// puller with the platform contract (v0.3, deferred). v0.1 ships
// only CSV upload as the import path — no module code required for
// static datasets.
//
// See docs/modules/catalogs.md for the full design.

import { defineModule } from "@cobblr/platform-contract";

export default defineModule({
  name: "core-catalogs",
  version: "0.1.11",
  displayName: "Catalogs",
  description:
    "Bring in reference lists (a parts catalog, an ingredient list) and match your own things to them.",
  icon: "library",
  band: "stock",
  autoEnable: true, // ambient capability — on for every workspace

  schema: {
    tablePrefix: "core_catalogs_",
    migrationsDir: "./migrations",
  },

  lifecycle: {
    onBoot: async () => {
      const { registerMatchesToDeletedEntriesHeal } = await import("./heal-matches-to-deleted-entries.js");
      registerMatchesToDeletedEntriesHeal();
    },
  },

  api: () => import("./api/index.js"),

  provides: {
    entityKinds: [
      {
        id: "core-catalogs:catalog",
        createEndpoint: "/catalogs",
        updateEndpoint: "/catalogs/{id}",
        deleteEndpoint: "/catalogs/{id}",
        deleteBy: "admin",
        displayName: "Catalog",
        displayNamePlural: "Catalogs",
        icon: "library",
        fields: [
          { name: "name", type: "text", role: "title" },
          { name: "description", type: "text", role: "summary" },
          { name: "source_url", type: "url" },
          { name: "puller_id", type: "text" },
          { name: "metadata", type: "object" },
          // Recomputed from COUNT(*) of the catalog's entries on every sync, so a
          // caller setting it is overwritten without being told. Found by the
          // no-silent-field-drop probe.
          { name: "entry_count", type: "number", role: "quantity", readOnly: true },
          // The kinds this catalog's entries describe, from its schema. Exposed
          // so another module reading the catalog through the platform sees
          // it: unexposed, every read said "binds to anything" and a colour
          // table was offered as a brick's part at a scan's confirm (#6888).
          { name: "bindable_to_kinds", type: "object", readOnly: true },
        ],
        getEndpoint: "/catalogs/{id}",
        detailRoute: "/configuration/catalogs/{id}",
        profile: "digital-record",
        exposableFields: [
          "name",
          "description",
          "source_url",
          "puller_id",
          "entry_count",
          "bindable_to_kinds",
          "metadata",
        ],
      },
      {
        // AI-CRUD: none — entries are import-owned (the catalog importer
        // writes them); ad-hoc creates would bypass provenance.
        id: "core-catalogs:entry",
        displayName: "Catalog entry",
        displayNamePlural: "Catalog entries",
        icon: "book-open",
        fields: [
          // `name` is the conventional display title — payload->>'name'
          // by default; catalogs override via schema.title_column at
          // creation time. The resolver applies the override at
          // lookup time.
          { name: "name", type: "text", role: "title" },
          { name: "description", type: "text", role: "summary" },
          { name: "image_url", type: "image-path", role: "image" },
          { name: "external_id", type: "text", role: "subtitle" },
          { name: "catalog_id", type: "text" },
        ],
        profile: "digital-record",
        exposableFields: [
          "name",
          "description",
          "image_url",
          "external_id",
          "catalog_id",
        ],
      },
    ],
    // Pillar B — the platform action that matches a user entity to
    // a catalog entry. The handler creates a pairing with
    // relationship_kind='matches'.
    //
    // (Actions live on `exposes.actions` per the manifest contract.)
  },

  exposes: {
    events: [
      "core-catalogs.catalog.created",
      "core-catalogs.catalog.updated",
      "core-catalogs.catalog.deleted",
      "core-catalogs.catalog.synced",
    ],
    actions: [
      {
        group: "service",
        id: "core-catalogs:refresh",
        changes: "records",
        // ADMIN-ONLY: the page's own route POST /catalogs/:id/pull gates on this action's own id, owner or admin (catalogs.ts)
        runBy: "admin",
        examples: ["refresh this catalog", "pull the latest from the source"],
        label: "Refresh from source",
        description:
          "Re-fetch this catalog from its source URL and import what comes back, replacing the entries. Only works for a catalog that HAS a source URL: one built by importing a CSV has nothing to refresh from, and says so.",
        icon: "refresh-cw",
        appliesTo: { kinds: ["core-catalogs:catalog"] },
        invokeHandler: "core-catalogs.refresh",
      },
      {
        group: "service",
        id: "core-catalogs:match-to-catalog",
        changes: "records",
        examples: ["match this to the catalog", "which catalogue entry is this"],
        label: "Match to catalog",
        description:
          "Link this entity to a row in an imported reference catalog. Opens a picker over installed catalogs; on confirm, writes an entity_pairings row with relationship_kind='matches'.",
        // Default to the kinds where catalog matching is meaningful.
        // Locations / catalogs themselves / bundles / users / org_modules
        // never want this. Workspaces can broaden via the per-org
        // `entity_action_org_overrides.applies_to_override` jsonb if
        // they really need a different kind to be matchable.
        // Each catalog can further declare `schema.bindable_to_kinds`
        // to scope WHICH catalogs the picker offers for a given
        // source kind (e.g. Rebrickable only binds to inventory:part).
        appliesTo: {
          kinds: ["inventory:part", "assets:asset", "machines:machine"],
        },
        // No server-side handler — the click navigates to a picker
        // page that creates the pairing via /pairings on confirm.
        // (v0.2 may add an invokeHandler so wires can auto-match
        // when an entity is created, but that needs a matchCandidates
        // function from a puller; CSV catalogs have no auto-match
        // heuristic so it'd misfire.)
        invokeRoute:
          "/configuration/catalogs/match?source_kind={entityKind}&source_id={entityId}",
      },
    ],
  },

  subscribes: [],
});
