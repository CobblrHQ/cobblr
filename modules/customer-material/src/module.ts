// customer-material: a customer's own parts, here to be worked on.
//
// A job shop that coats, plates, machines or heat-treats what its customers
// send works on property that is not its own. This is the account of it:
// received against the customer's PO, where it is, how many were processed,
// scrapped or missing, what went back on which packing list, and an invoice
// for the work and never for the parts. The pieces are counted in Inventory as
// stock owned by the customer, which holds no cost and cannot be sold.

import { defineModule } from "@cobblr/platform-contract";

export default defineModule({
  name: "customer-material",
  version: "0.1.6",
  displayName: "Customer Material",
  description: "Your customers' own parts: received against their PO, worked on, sent back with a packing list, and only the work invoiced.",
  icon: "package-open",
  band: "stock",

  schema: { tablePrefix: "customer_material_", migrationsDir: "./migrations" },
  api: () => import("./api/index.js"),
  dependencies: [],
  lifecycle: {
    onBoot: async () => {
      const { registerCustomerMaterialCutover } = await import("./cutover.js");
      registerCustomerMaterialCutover();
      const { registerCustodyWriter } = await import("./custody.js");
      registerCustodyWriter();
      const { registerRecoverySweep } = await import("./recovery.js");
      registerRecoverySweep();
    },
  },

  provides: {
    entityKinds: [
      {
        id: "customer-material:receipt",
        primary: true,
        listEndpoint: "/receipts",
        getEndpoint: "/receipts/{id}",
        createEndpoint: "/receipts",
        updateEndpoint: "/receipts/{id}",
        deleteEndpoint: "/receipts/{id}",
        deleteBy: "member",
        displayName: "Customer receipt",
        displayNamePlural: "Customer receipts",
        icon: "package-open",
        profile: "digital-record",
        fields: [
          { name: "receipt_number", type: "text", role: "title", readOnly: true },
          { name: "customer_name", type: "text", role: "summary", readOnly: true },
          { name: "customer_po", type: "text" },
          { name: "packing_slip", type: "text" },
          { name: "received_on", type: "date" },
          { name: "condition", type: "text" },
          { name: "qty_received", type: "number", readOnly: true },
          { name: "qty_processed", type: "number", readOnly: true },
          { name: "qty_consumed", type: "number", readOnly: true },
          { name: "qty_lost", type: "number", readOnly: true },
          { name: "qty_here", type: "number", readOnly: true },
          { name: "notes", type: "text" },
          { name: "unit_price", type: "number", readOnly: true, aggregate: "none" },
          { name: "price_basis", type: "text", readOnly: true },
          { name: "metadata", type: "object" },
        ],
        exposableFields: ["receipt_number", "customer_name", "customer_po", "packing_slip", "received_on", "condition", "qty_received", "qty_processed", "qty_consumed", "qty_lost", "qty_here", "metadata"],
        detailRoute: "/customer-material/{id}",
      },
    ],
  },

  exposes: {
    events: [
      "customer-material.receipt.created",
      // Pieces counted as processed, scrapped or missing, with the reason.
      "customer-material.work.recorded",
      // A shipment went back to the customer.
      "customer-material.parts.returned",
    ],
    actions: [
      {
        // UI-SCREEN: /customer-material
        group: "stock",
        id: "customer-material:receive",
        changes: "records",
        runBy: "member",
        examples: ["Acme dropped off 200 brackets to be coated", "receive the customer's parts on PO 4471"],
        label: "Receive customer parts",
        description: "Take in parts that belong to a customer, against their PO. They are counted in stock as the customer's: no cost, never sold. Args: { customer: { kind?, id?, name }, lines: [{ part_number?, description, qty_received, unit?, qty_expected? (what their slip says), qty_damaged?, damage_note?, location_id?, service? (the work to do), unit_price?, price_basis? (piece or lot) }], customer_po?, packing_slip?, received_on?, notes? }.",
        icon: "package-open", scope: "workspace" as const, invokeHandler: "customer-material.receive",
        argsSchema: {
          customer: { label: "Whose parts: { kind?, id?, name }", type: "json", required: true },
          lines: { label: "What came in, one entry per part number", type: "json", required: true },
          customer_po: { label: "The customer's PO number", type: "text" },
          packing_slip: { label: "The customer's packing slip number", type: "text" },
          received_on: { label: "The day it came in (YYYY-MM-DD)", type: "text" },
          notes: { label: "Notes on how it arrived", type: "text" },
        },
      },
      {
        // UI-SCREEN: /customer-material
        group: "stock",
        id: "customer-material:whats-here",
        changes: "records",
        effect: "none",
        runBy: "member",
        examples: ["what of Acme's is on our floor", "which customer parts do we still have"],
        label: "What of each customer's is here",
        description: "Read every customer's parts still in the shop: how many, on which receipt and PO, at which operation and job, where they are, and how many are ready to go back. Changes nothing. Args: { customer? }.",
        scope: "workspace" as const,
        invokeHandler: "customer-material.whats-here",
        userInvokable: true,
        argsSchema: { customer: { label: "One customer's name (optional)", type: "text" } },
      },
      {
        // UI-SCREEN: /customer-material/{id}
        group: "stock",
        id: "customer-material:set-line",
        changes: "records",
        runBy: "member",
        examples: ["those brackets are at the cure oven now", "charge 1.85 a piece for the powder coat"],
        label: "Change a line of customer parts",
        description: "Set the work to do and its price on a line of a receipt, or the job and operation it is at. Args: { line_id, service?, unit_price?, price_basis? (piece or lot), job_kind?, job_id?, job_label?, operation?, part_number?, description?, damage_note? }. Counts have their own action.",
        scope: "workspace" as const,
        invokeHandler: "customer-material.set-line",
        userInvokable: true,
        argsSchema: {
          line_id: { label: "The line's id", type: "text", required: true },
          service: { label: "The work to do", type: "text" },
          unit_price: { label: "Price for the work", type: "number" },
          price_basis: { label: "piece or lot", type: "text" },
          job_kind: { label: "Kind of the job record it is on", type: "text" },
          job_id: { label: "The job's id", type: "text" },
          job_label: { label: "What the job is called", type: "text" },
          operation: { label: "The operation it is at", type: "text" },
          part_number: { label: "The customer's part number", type: "text" },
          description: { label: "What the parts are", type: "text" },
          damage_note: { label: "Damage seen when it arrived", type: "text" },
        },
      },
      {
        // UI-SCREEN: /customer-material/{id}
        group: "stock",
        id: "customer-material:report-work",
        changes: "records",
        runBy: "member",
        undoable: true,
        examples: ["198 of the brackets are coated and 2 were scrapped", "3 of Acme's parts are missing"],
        label: "Count work on customer parts",
        description: "Record how many of a customer's parts were processed, scrapped or are missing. Name the line, or the job it is on. Scrapped and missing need a reason, which the customer is told on the packing list. The same key twice counts once. Args: { line_id? | job_id? + job_kind?, processed?, scrapped?, short?, reason?, operation?, key? }.",
        scope: "workspace" as const,
        invokeHandler: "customer-material.report-work",
        userInvokable: true,
        readsFromEvent: ["job_id", "processed", "scrapped"],
        argsSchema: {
          line_id: { label: "The line's id", type: "text" },
          job_id: { label: "Or the job it is on", type: "text" },
          job_kind: { label: "The job's kind", type: "text" },
          processed: { label: "How many were processed", type: "number" },
          scrapped: { label: "How many were scrapped", type: "number" },
          short: { label: "How many are missing", type: "number" },
          reason: { label: "Why, for scrapped or missing", type: "text" },
          operation: { label: "The operation they are at now", type: "text" },
          key: { label: "The report's own key, so it counts once", type: "text" },
        },
      },
      {
        // NO-PHRASING: the way back for a count or a shipment, run from Undo
        group: "more",
        id: "customer-material:undo-work",
        changes: "records",
        runBy: "member",
        internal: true,
        examples: ["take back that count of scrapped brackets"],
        label: "Take back a count of customer parts",
        description: "Internal, the inverse of counting work or sending parts back: the counts and the stock go back as they were. Refused once those pieces are invoiced. Args: { move_ids } or { return_id }.",
        scope: "workspace" as const,
        invokeHandler: "customer-material.undo-work",
        userInvokable: false,
        argsSchema: { move_ids: { label: "The counts to take back", type: "json" }, return_id: { label: "Or the shipment to take back", type: "text" } },
      },
      {
        // UI-SCREEN: /customer-material/{id}
        group: "stock",
        id: "customer-material:return-parts",
        changes: "records",
        runBy: "member",
        undoable: true,
        examples: ["send Acme's finished brackets back", "ship those parts back with FedEx 7712"],
        label: "Send parts back",
        description: "Send a customer's parts back and make the packing list: their part numbers and PO, what is in the box, and what was scrapped or is missing and why. Without lines, every processed piece still here goes. Args: { receipt_id?, lines?: [{ line_id, qty }], carrier?, tracking_number?, returned_on?, notes? }.",
        appliesTo: { kinds: ["customer-material:receipt"] },
        invokeHandler: "customer-material.return-parts",
        userInvokable: true,
        argsSchema: {
          receipt_id: { label: "The receipt's id", type: "text" },
          lines: { label: "What is in the box: [{ line_id, qty }]", type: "json" },
          carrier: { label: "The carrier, if the number does not say", type: "text" },
          tracking_number: { label: "The tracking number", type: "text" },
          returned_on: { label: "The day it went (YYYY-MM-DD)", type: "text" },
          notes: { label: "A note on the packing list", type: "text" },
        },
      },
      {
        // UI-SCREEN: /customer-material/{id}
        group: "buy",
        id: "customer-material:invoice-service",
        changes: "records",
        runBy: "member",
        examples: ["invoice Acme for the coating", "bill the work done on that receipt"],
        label: "Invoice the work",
        description: "Invoice the work done on a customer's parts, never the parts: the pieces processed and not yet invoiced, at the price per piece or lot on each line, as a numbered invoice in Sales. When several customers have the receipt's typed name it answers which_customer with choices: ask the person, then send customer_id, or new_customer: true for somebody new. Args: { receipt_id?, shop_name?, tax_rate?, deadline?, customer_id?, new_customer? }.",
        appliesTo: { kinds: ["customer-material:receipt"] },
        invokeHandler: "customer-material.invoice-service",
        userInvokable: true,
        argsSchema: {
          receipt_id: { label: "The receipt's id", type: "text" },
          shop_name: { label: "Your name on the invoice, when it is not the workspace's", type: "text" },
          tax_rate: { label: "Tax percentage", type: "number" },
          deadline: { label: "When it is due (YYYY-MM-DD)", type: "text" },
          customer_id: { label: "Which customer on file it is, when several have the typed name", type: "text" },
          new_customer: { label: "Add the typed name as a new customer", type: "boolean" },
        },
      },
    ],
  },

  subscribes: [],
});
