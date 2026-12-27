// The app-readable data sources: what an app may read beyond records, as the
// kernel and each loaded module DECLARE it (packages/platform-contract/src/
// app-sources.ts). One registry answers the app token's path allowlist, the
// sources list the App Player and the editor read, and the validation of a
// block that names a source. Core never imports a module: a module's sources
// are read off its manifest, so one that joins later is reachable with no
// change here or in core-apps.

import { placeAppSource, appSourceReads, type AppSource, type AppSourceDecl, type AppSourceListing } from "@cobblr/platform-contract/app-sources";
import { meta } from "../db/meta.js";
import { listEntries } from "../modules/registry.js";

/** What the kernel itself lets an app read: the workspace's activity and what needs its owner. */
export const KERNEL_APP_SOURCES: readonly AppSourceDecl[] = [
  { id: "people", label: "People roster", description: "The same stable people ids for assigning work and clocking in: account sign-in, clock-only, departed and disabled status with eligibility. No second worker list.", route: "/people", method: "people" },
  {
    id: "activity",
    label: "Activity feed",
    description:
      "What changed in the workspace, newest first: who did what, when, in words, each row with its module and kind. Takes limit (at most 100), before (the next_before of the page before), module (only rows a module wrote), kind (only one kind of record, as 'part' or 'inventory:part') and actions (comma-separated). A row the viewer may not read is hidden.",
    route: "/activity",
    query: [
      { name: "limit", description: "Page size, at most 100." },
      { name: "before", description: "Rows older than this entry id (the previous page's next_before)." },
      { name: "module", description: "Only what this module wrote, e.g. inventory." },
      { name: "kind", description: "Only one kind of record, e.g. part or inventory:part." },
      { name: "actions", description: "Comma-separated action names." },
    ],
    method: "activity",
    block: { renderer: "activity", label: "Activity feed", description: "What changed lately, newest first. Filter it to one module or kind." },
  },
  {
    id: "attention",
    label: "What needs you",
    description:
      "What needs the owner now, the dashboard's needs-you feed: one row per kind of thing with its count and a few examples (low stock, dates overdue or coming, captures to file, a print waiting on its bed).",
    route: "/attention",
    method: "attention",
    block: { renderer: "attention", label: "Needs you", description: "What is waiting on the owner: a confirm, a failed print, a low spool, a date coming." },
  },
];

/** Every declared source, the kernel's first, then each loaded module's off its manifest. */
export function registeredAppSources(): AppSource[] {
  const out: AppSource[] = KERNEL_APP_SOURCES.map((d) => placeAppSource(null, d));
  for (const { manifest } of listEntries()) {
    for (const d of manifest.exposes?.appSources ?? []) out.push(placeAppSource(manifest.name, d as AppSourceDecl));
  }
  return out;
}

/** Whether an app token may GET this workspace-relative path as a declared source. */
export function appSourcePathAllowed(rel: string): boolean {
  return appSourceReads(registeredAppSources(), rel);
}

/** The sources an app in this workspace can be offered, each with whether its module is on. */
export async function listAppSources(orgId: string): Promise<AppSourceListing[]> {
  const on = new Set((await meta.selectFrom("org_modules").select("module_name").where("org_id", "=", orgId).execute()).map((r) => r.module_name));
  return registeredAppSources().map((s) => ({ ...s, enabled: s.module === null || on.has(s.module) }));
}
