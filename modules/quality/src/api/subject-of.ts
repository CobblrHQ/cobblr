// What every action on a held, inspected or reported record starts with.
import { platform } from "@cobblr/platform-contract";
import type { Kysely } from "kysely";
import type { QualityDB } from "../db.js";
import { readSubject, type Subject } from "../subject.js";

export const qualityDb = async (orgId: string): Promise<Kysely<QualityDB>> => (await platform().tenants.getDb(orgId)) as Kysely<QualityDB>;

export async function subjectOf(orgId: string, e: { kind: string; id: string }): Promise<Subject> {
  return readSubject(orgId, e.kind, e.id);
}
