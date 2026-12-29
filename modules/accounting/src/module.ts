// accounting: the books. A double-entry ledger that other modules post into
// through events, never by import, and that a person reads as a trial balance,
// a profit and loss and a balance sheet.
//
// The ledger's rules (an entry balances, a posting never changes, a closed
// period takes nothing) live in the database: migrations/0001_init.sql.
// Design: docs/modules/accounting.md.

import { defineModule, type ModuleActionInput } from "@cobblr/platform-contract";
import { readdirSync } from "node:fs";

// The module's actions, one file each under ./actions/ (#7382), in name order.
const ACTIONS_DIR = new URL("./actions/", import.meta.url);
const actions: ModuleActionInput[] = await Promise.all(
  readdirSync(ACTIONS_DIR)
    .filter((f) => /\.(js|ts)$/.test(f) && !/\.d\.ts$|\.test\./.test(f))
    .sort()
    .map(async (f) => ((await import(new URL(f, ACTIONS_DIR).href)) as { default: ModuleActionInput }).default),
);

export default defineModule({
  name: "accounting",
  version: "0.1.8",
  displayName: "Accounting",
  description: "The books: a chart of accounts, journal entries that always balance, what customers owe and what you owe vendors, checks and bank files, and the trial balance, profit and loss and balance sheet.",
  icon: "landmark",
  band: "stock",
  autoEnable: false,

  schema: { tablePrefix: "accounting_", migrationsDir: "./migrations" },

  api: () => import("./api/index.js"),

  dependencies: [],

  provides: {
    entityKinds: [
      {
        // The only record kind here. Any member can list a kind, so entries,
        // balances and reports are not kinds: admins read them through the
        // routes and accounting:read-report.
        id: "accounting:account",
        primary: true,
        displayName: "Account",
        displayNamePlural: "Accounts",
        icon: "landmark",
        profile: "digital-record",
        fields: [
          { name: "name", type: "text", role: "title", required: true },
          { name: "number", type: "text", role: "summary", required: true },
          { name: "type", type: "text", required: true },
          { name: "archived", type: "boolean" },
          { name: "metadata", type: "object" },
        ],
        exposableFields: ["name", "number", "type", "archived"],
        detailRoute: "/accounting/accounts/{id}",
        getEndpoint: "/accounts/{id}",
        createEndpoint: "/accounts",
        updateEndpoint: "/accounts/{id}",
        deleteEndpoint: "/accounts/{id}",
        deleteBy: "admin",
      },
    ],
  },

  exposes: { events: [], actions },

  // An order's invoice, payments and returns become receivables (order-money.ts);
  // what arrives on a purchase order waits for its bill (receipts.ts); what a
  // job costs is work in process until it closes (job-costs.ts).
  subscribes: ["sales.order.money_changed", "purchases.order_item.received", "purchases.order_item.unreceived", "purchases.order_item.returned", "builds.job.cost_changed", "quality.stock.cost_changed"],
});
