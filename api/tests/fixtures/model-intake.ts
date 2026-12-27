// Helpers for the Models table's tests: install the bundle with Models on,
// unpack a zip through the real door as the web does, drop its lines.
import { readFileSync } from "node:fs";
import { expect } from "vitest";
import { BASE, http, org, type TestSession } from "../helpers.js";

const bundle = JSON.parse(readFileSync(new URL("../../../bundles/3d-printers.json", import.meta.url), "utf8")).manifest;

export interface Line { path: string; filename: string; status: string; file_id?: string; mime_type?: string; zip?: string }
export interface Outcome { outcome: string; record_id?: string; title?: string; filename: string }
export interface Model { id: string; name: string; metadata: Record<string, unknown> }

/** Unpack a zip through the real door, as the web does, and tag each line with its zip. */
export async function unpack(s: TestSession, zipName: string, bytes: Buffer): Promise<Line[]> {
  const form = new FormData();
  form.append("file", new Blob([bytes], { type: "application/zip" }), zipName);
  const res = await fetch(`${BASE}${org(s, "/modules/core-files/files/import-zip")}`, { method: "POST", headers: { Authorization: `Bearer ${s.token}` }, body: form });
  expect(res.ok, await res.clone().text()).toBe(true);
  return ((await res.json()) as { lines: Line[] }).lines.map((l) => ({ ...l, zip: zipName }));
}

export async function install(s: TestSession): Promise<void> {
  await http(s, org(s, "/bundles/install"), { method: "POST", body: { manifest: bundle, confirm: true, enabled_features: ["models"] } });
}

export function drop(s: TestSession, lines: unknown[], values?: Record<string, string>) {
  return http<{ results: Outcome[]; created: number; existing: number; attached: number; skipped: number }>(s, org(s, "/instances/models/file-intake"), {
    method: "POST",
    body: { lines, ...(values ? { values } : {}) },
  });
}

