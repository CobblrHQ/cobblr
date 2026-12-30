// quality: inspection plans and results, holds, nonconformance reports and
// certificates of conformance.
//
// A shop checks work, stops what is wrong, decides what happens to it and says
// why. The kinds and rules are the same for any shop: a coating's film
// thickness, a turned part's diameter and a cake's core temperature are one
// "measure" check with limits.
//
// Holds are enforced where the act happens (stock leaving, a step starting, an
// order shipping) through platform().blocks, never by those modules reading this
// one. Inventory, builds and sales work unchanged with this module off.
//
// Spec: docs/modules/quality.md

import { defineModule } from "@cobblr/platform-contract";

/** What can be inspected, held or reported from its own page. */
const SUBJECTS = ["inventory:part", "builds:build", "sales:order"];

export default defineModule({
  name: "quality",
  version: "0.1.5",
  maturity: "beta",
  displayName: "Quality",
  description:
    "Write down what to check and what passes, record inspections from a phone, put failed work on hold so it can't be used or shipped, decide what happens to it, and print a certificate for what passed.",
  icon: "badge-check",
  band: "stock",
  autoEnable: false, // opt-in: "do you inspect what you make or buy?"

  schema: {
    tablePrefix: "quality_",
    migrationsDir: "./migrations",
  },

  api: () => import("./api/index.js"),

  dependencies: [],
  operatesOn: ["inventory", "builds", "sales"],

  provides: {
    entityKinds: [
      {
        id: "quality:plan",
        displayName: "Inspection plan",
        displayNamePlural: "Inspection plans",
        icon: "list-checks",
        profile: "digital-record",
        fields: [
          { name: "name", type: "text", role: "title", required: true },
          { name: "description", type: "text", role: "summary" },
          { name: "subject_kind", type: "text" },
          { name: "subject_id", type: "text" },
          { name: "subject_title", type: "text", readOnly: true },
          { name: "step", type: "text" },
          { name: "sampling", type: "object" },
          { name: "characteristics", type: "object", required: true },
          { name: "active", type: "boolean" },
          { name: "metadata", type: "object" },
        ],
        exposableFields: ["name", "description", "subject_title", "step", "active", "metadata"],
        detailRoute: "/quality/plans/{id}",
        getEndpoint: "/plans/{id}",
        createEndpoint: "/plans",
        updateEndpoint: "/plans/{id}",
        deleteEndpoint: "/plans/{id}",
        deleteBy: "member",
      },
      {
        // AI-CRUD: create, delete: a result is evidence. quality:record-inspection judges and writes it, nothing deletes it, and an update reaches only the workspace's own fields.
        id: "quality:inspection",
        displayName: "Inspection",
        displayNamePlural: "Inspections",
        icon: "clipboard-check",
        profile: "digital-record",
        fields: [
          { name: "name", type: "text", role: "title", required: true },
          { name: "result", type: "text", role: "subtitle" },
          { name: "plan_name", type: "text" },
          { name: "subject_title", type: "text" },
          { name: "step", type: "text" },
          { name: "lot", type: "text" },
          { name: "failed_pieces", type: "number" },
          { name: "sample_size", type: "number" },
          { name: "reinspection", type: "boolean" },
          { name: "inspected_at", type: "date" },
          { name: "metadata", type: "object" },
        ],
        exposableFields: ["name", "result", "plan_name", "subject_title", "step", "lot", "failed_pieces", "sample_size", "reinspection", "inspected_at", "metadata"],
        detailRoute: "/quality/inspections/{id}",
        getEndpoint: "/inspections/{id}",
        updateEndpoint: "/inspections/{id}",
      },
      {
        // AI-CRUD: create, delete: a hold is placed by quality:place-hold and let go by quality:release-hold, which needs its own permission; an update reaches only the workspace's own fields.
        id: "quality:hold",
        displayName: "Hold",
        displayNamePlural: "Holds",
        icon: "octagon-pause",
        profile: "digital-record",
        fields: [
          { name: "name", type: "text", role: "title", required: true },
          { name: "reason", type: "text", role: "summary" },
          { name: "status", type: "text", role: "subtitle" },
          { name: "subject_title", type: "text" },
          { name: "qty", type: "number" },
          { name: "lot", type: "text" },
          { name: "placed_at", type: "date" },
          { name: "released_at", type: "date" },
          { name: "metadata", type: "object" },
        ],
        exposableFields: ["name", "reason", "status", "subject_title", "qty", "lot", "placed_at", "released_at", "metadata"],
        detailRoute: "/quality/holds/{id}",
        getEndpoint: "/holds/{id}",
        updateEndpoint: "/holds/{id}",
      },
      {
        // AI-CRUD: create, delete: quality:open-ncr writes one with its hold and a failed inspection opens one; a report is closed (quality:close-ncr), never deleted.
        id: "quality:ncr",
        displayName: "Nonconformance report",
        displayNamePlural: "Nonconformance reports",
        icon: "triangle-alert",
        profile: "digital-record",
        fields: [
          { name: "name", type: "text", role: "title", readOnly: true },
          { name: "title", type: "text", role: "summary" },
          { name: "description", type: "text" },
          { name: "status", type: "text", role: "subtitle", readOnly: true },
          { name: "source", type: "text", readOnly: true },
          { name: "disposition", type: "text", readOnly: true },
          { name: "subject_title", type: "text", readOnly: true },
          { name: "lot", type: "text", readOnly: true },
          { name: "qty", type: "number", readOnly: true },
          { name: "cause", type: "text" },
          { name: "corrective_action", type: "text" },
          { name: "opened_at", type: "date", readOnly: true },
          { name: "closed_at", type: "date", readOnly: true },
          { name: "metadata", type: "object" },
        ],
        exposableFields: ["name", "title", "description", "status", "source", "disposition", "subject_title", "lot", "qty", "cause", "corrective_action", "opened_at", "closed_at", "metadata"],
        detailRoute: "/quality/ncrs/{id}",
        getEndpoint: "/ncrs/{id}",
        updateEndpoint: "/ncrs/{id}",
      },
      {
        // AI-CRUD: create, delete: a certificate is a signed statement to a customer. quality:issue-certificate writes it from the records and quality:void-certificate withdraws it; an update reaches only the workspace's own fields, never what was signed.
        id: "quality:certificate",
        displayName: "Certificate of conformance",
        displayNamePlural: "Certificates of conformance",
        icon: "file-badge",
        profile: "digital-record",
        fields: [
          { name: "name", type: "text", role: "title", required: true },
          { name: "customer", type: "text", role: "subtitle" },
          { name: "order_title", type: "text" },
          { name: "po_number", type: "text" },
          { name: "shipment", type: "text" },
          { name: "spec", type: "text", role: "summary" },
          { name: "signed_name", type: "text" },
          { name: "issued_at", type: "date" },
          { name: "voided_at", type: "date" },
          { name: "void_reason", type: "text" },
          { name: "metadata", type: "object" },
        ],
        exposableFields: ["name", "customer", "order_title", "po_number", "shipment", "spec", "signed_name", "issued_at", "voided_at", "void_reason", "metadata"],
        detailRoute: "/quality/certificates/{id}",
        getEndpoint: "/certificates/{id}",
        updateEndpoint: "/certificates/{id}",
      },
      {
        id: "quality:certificate-template",
        displayName: "Certificate template",
        displayNamePlural: "Certificate templates",
        icon: "file-pen",
        profile: "digital-record",
        fields: [
          { name: "name", type: "text", role: "title", required: true },
          { name: "title", type: "text" },
          { name: "customer", type: "text", role: "subtitle" },
          { name: "spec", type: "text", role: "summary" },
          { name: "statement", type: "text", required: true },
          { name: "signer_title", type: "text" },
          { name: "show_results", type: "boolean" },
          { name: "needs_inspection", type: "boolean" },
          { name: "active", type: "boolean" },
          { name: "metadata", type: "object" },
        ],
        exposableFields: ["name", "title", "customer", "spec", "statement", "signer_title", "show_results", "needs_inspection", "active", "metadata"],
        detailRoute: "/quality/templates/{id}",
        getEndpoint: "/certificate-templates/{id}",
        createEndpoint: "/certificate-templates",
        updateEndpoint: "/certificate-templates/{id}",
        deleteEndpoint: "/certificate-templates/{id}",
        deleteBy: "admin",
      },
    ],
  },

  contributes: {
    panels: SUBJECTS.map((target) => ({
      id: "quality:checks",
      surface: "entity-detail-panel" as const,
      target,
      title: "Quality",
      // Something to hold and measure: a subscription has nothing to inspect.
      ...(target === "inventory:part" ? { appliesTo: { traits: ["physical"] } } : {}),
    })),
  },

  exposes: {
    events: [
      "quality.inspection.passed",
      "quality.inspection.failed",
      "quality.hold.placed",
      "quality.hold.released",
      "quality.ncr.opened",
      "quality.ncr.dispositioned",
      "quality.ncr.closed",
      "quality.stock.cost_changed",
      "quality.certificate.issued",
      "quality.certificate.voided",
    ],
    eventPayloads: {
      "quality.stock.cost_changed": ["ncrId", "rev", "costs"],
      "quality.inspection.passed": ["inspectionId", "number", "planName", "subjectKind", "subjectId", "subjectTitle"],
      "quality.inspection.failed": ["inspectionId", "number", "planName", "subjectKind", "subjectId", "subjectTitle"],
      "quality.hold.placed": ["holdId", "number", "subjectKind", "subjectId", "subjectTitle", "reason"],
      "quality.hold.released": ["holdId", "number", "subjectKind", "subjectId", "subjectTitle"],
      "quality.ncr.opened": ["ncrId", "number", "title", "subjectKind", "subjectId", "subjectTitle"],
      "quality.ncr.dispositioned": ["ncrId", "number", "disposition", "qty", "subjectKind", "subjectId", "subjectTitle"],
      "quality.ncr.closed": ["ncrId", "number", "cause", "subjectKind", "subjectId"],
      "quality.certificate.issued": ["certificateId", "number", "orderId", "customer"],
      "quality.certificate.voided": ["certificateId", "number", "orderId", "reason"],
    },
    actions: [
      {
        group: "make",
        id: "quality:record-inspection",
        changes: "records",
        runBy: "member",
        examples: ["film thickness on this job read 2.4, 2.6 and 2.5", "record the first piece inspection, it passed"],
        label: "Record an inspection",
        description:
          "Record what was measured against an inspection plan (quality:plan holds its checks and limits). Every required check on every sampled piece needs an answer. Out of limits is a fail: the record, or the lot named, goes on hold and a nonconformance report opens. A pass after rework releases its hold.",
        icon: "clipboard-check",
        appliesTo: { kinds: SUBJECTS },
        invokeHandler: "quality.record-inspection",
        argsSchema: {
          plan: { label: "Which inspection plan: its name or id (optional when only one fits)", type: "text" },
          results: { label: "The readings: [{ key, piece, values: [2.4, 2.6] }] for a measurement, [{ key, piece, value: true }] for pass or fail, [{ key, piece, value: \"5B\" }] for a choice. key is the check's key in the plan; gauge: { kind, id } names the tool used", type: "json", required: true },
          lot: { label: "The lot or batch number checked (optional)", type: "text" },
          lot_size: { label: "How many pieces are in the lot or job (needed when the plan samples by size)", type: "number" },
          sample_size: { label: "How many were checked, when more than the plan asks", type: "number" },
          step: { label: "The step it was checked at (optional)", type: "text" },
          notes: { label: "Notes (optional)", type: "text" },
        },
        // The person's door is the Quality panel's form, which draws the plan's
        // checks; a list of readings is not a button's argument box.
        userInvokable: false,
      },
      {
        group: "make",
        id: "quality:place-hold",
        changes: "records",
        runBy: "member",
        examples: ["put this job on hold, the colour is wrong", "hold lot 88 of this powder"],
        label: "Put on hold",
        description: "Stop this from being used, continued or shipped until the hold is released. On stock, hold all of it, a count of it (qty) or one lot (lot). On a job or an order, all of it.",
        icon: "octagon-pause",
        appliesTo: { kinds: SUBJECTS },
        invokeHandler: "quality.place-hold",
        argsSchema: {
          reason: { label: "Why", type: "text", required: true },
          qty: { label: "How many (stock only; leave empty for all)", type: "number" },
          lot: { label: "Which lot or batch (stock only)", type: "text" },
        },
      },
      {
        group: "make",
        id: "quality:open-ncr",
        changes: "records",
        runBy: "member",
        examples: ["the customer sent three back scratched", "report orange peel on this job"],
        label: "Report a problem",
        description: "Open a nonconformance report on this: what is wrong, how many, and which lot. It goes on hold too unless hold is false.",
        icon: "triangle-alert",
        appliesTo: { kinds: SUBJECTS },
        invokeHandler: "quality.open-ncr",
        argsSchema: {
          title: { label: "What is wrong", type: "text", required: true },
          description: { label: "Details (optional)", type: "text" },
          qty: { label: "How many (optional)", type: "number" },
          lot: { label: "Which lot or batch (optional)", type: "text" },
          step: { label: "Which step it happened at (optional)", type: "text" },
          customer_return: { label: "A customer sent it back", type: "boolean" },
          hold: { label: "Put it on hold (yes unless you say no)", type: "boolean" },
        },
      },
      {
        group: "make",
        id: "quality:release-hold",
        changes: "records",
        primary: true,
        // ADMIN-ONLY: letting held work be used or shipped is the decision the hold exists for; grant it to a quality role
        runBy: "admin",
        examples: ["release the hold on this", "HOLD-0004 is fine, let it go"],
        label: "Release the hold",
        description: "Let what is on hold be used, continued and shipped again. A hold that belongs to an undecided nonconformance report is released by deciding the report instead.",
        icon: "circle-check",
        appliesTo: { kinds: ["quality:hold"] },
        invokeHandler: "quality.release-hold",
        argsSchema: { note: { label: "Why it is fine (optional)", type: "text" } },
      },
      {
        group: "make",
        id: "quality:dispose-ncr",
        changes: "records",
        primary: true,
        // ADMIN-ONLY: deciding that bad parts are used, reworked, sent back or scrapped needs authority; grant it to a quality role
        runBy: "admin",
        examples: ["rework NCR-0003", "scrap the 4 bad ones on this report", "use them as is"],
        label: "Decide what happens to it",
        description:
          "Decide a nonconformance report: use as is (releases its hold), rework (adds a rework step to the one job the pieces are on; the hold stays until an inspection passes), return to vendor or scrap (takes the count off the shelf, or counts scrap at the job's step). Scrap or return fewer than it covers and the rest stay on hold, on a report of their own.",
        icon: "gavel",
        appliesTo: { kinds: ["quality:ncr"] },
        invokeHandler: "quality.dispose-ncr",
        argsSchema: {
          disposition: { label: "use as is, rework, return to vendor or scrap", type: "text", required: true },
          qty: { label: "How many (for scrap or return)", type: "number", ask: true },
          step: { label: "The step the scrap is counted at, or what to redo", type: "text", ask: true },
          job: { label: "Which job the bad pieces are on, by its number, when more than one is open", type: "text", ask: true },
          note: { label: "Note (optional)", type: "text", ask: true },
        },
      },
      {
        group: "make",
        id: "quality:close-ncr",
        changes: "records",
        runBy: "member",
        examples: ["close NCR-0003, the gun was set too low", "that report is finished, cause was a worn tool"],
        label: "Close the report",
        description: "Close a decided nonconformance report with what caused it and what changes so it does not happen again. Reworked work has to pass an inspection first.",
        icon: "circle-check-big",
        appliesTo: { kinds: ["quality:ncr"] },
        invokeHandler: "quality.close-ncr",
        argsSchema: {
          cause: { label: "What caused it", type: "text", required: true },
          corrective_action: { label: "What changes so it does not happen again (optional)", type: "text" },
        },
      },
      {
        group: "make",
        id: "quality:issue-certificate",
        changes: "records",
        // ADMIN-ONLY: it signs a statement to a customer in the shop's name; grant it to a quality role
        runBy: "admin",
        examples: ["issue a certificate of conformance for this order", "the customer needs a CoC with this shipment"],
        label: "Issue a certificate",
        description:
          "Sign a certificate of conformance for what this order ships: each line not certified yet, its lots, and the inspections it passed. Refused while anything on the order is on hold, or when a line has no passed inspection. The PDF is kept with the order's files.",
        icon: "file-badge",
        appliesTo: { kinds: ["sales:order"] },
        invokeHandler: "quality.issue-certificate",
        argsSchema: {
          template: { label: "Which template, by name (optional: the customer's own, else the first)", type: "text" },
          po_number: { label: "The customer's purchase order number (optional)", type: "text" },
          shipment: { label: "The shipment or tracking number (optional)", type: "text" },
          spec: { label: "The specification met, when it is not the template's (optional)", type: "text" },
        },
        // The person's door is the Quality panel on the order, which shows what
        // it will say before it is signed.
        userInvokable: false,
      },
      {
        group: "make",
        id: "quality:void-certificate",
        changes: "records",
        // ADMIN-ONLY: it withdraws a statement a customer may be holding; grant it to a quality role
        runBy: "admin",
        examples: ["void COC-0007, the PO number is wrong"],
        label: "Void the certificate",
        description: "Withdraw a certificate that is wrong. It stays on record marked void, its PDF leaves the order's files, and its items can be certified again. The customer is not told.",
        icon: "ban",
        appliesTo: { kinds: ["quality:certificate"] },
        invokeHandler: "quality.void-certificate",
        argsSchema: { reason: { label: "Why", type: "text", required: true } },
      },
    ],
  },

  subscribes: [],
});
