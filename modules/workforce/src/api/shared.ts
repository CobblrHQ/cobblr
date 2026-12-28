// What every operation shares. Each user action is ONE function here or in a
// sibling file; the route and the action handler both call it, so they cannot
// drift apart.
import { z } from "zod";
import { platform } from "@cobblr/platform-contract";
import { WORKSPACE_ZONE_UNSET, dayIn, dayLabel, type Day } from "@cobblr/platform-contract/day";
import { invalidBodyMessage } from "@cobblr/platform-contract/invalid-body";
import type { Kysely } from "kysely";
import type { WorkforceDB } from "../db.js";

export type Db = Kysely<WorkforceDB>;

export interface Actor {
  userId: string | null;
  /** May this caller see badge codes and clock somebody in as an admin. */
  admin: boolean;
}

export type Outcome<T = Record<string, unknown>> =
  | { ok: true; data: T; summary?: string }
  | { ok: false; error: string; status?: number };

export const done = <T>(data: T, summary?: string): Outcome<T> => ({ ok: true, data, summary });
export const refuse = (error: string, status = 422): Outcome<never> => ({ ok: false, error, status });

/** An empty string from a form or an action argument is "not given". */
export const blankAsAbsent = <S extends z.ZodTypeAny>(schema: S) => z.preprocess((v) => (v === "" || v === null ? undefined : v), schema);
/** An empty string is "clear it"; absent is "leave it". */
export const blankAsNull = <S extends z.ZodTypeAny>(schema: S) => z.preprocess((v) => (v === "" ? null : v), schema);

export const uuid = z.string().uuid();
export const text = (max: number) => z.string().trim().min(1).max(max);

export function read<S extends z.ZodTypeAny>(schema: S, input: unknown): { value: z.output<S> } | { refusal: Outcome<never> } {
  const parsed = schema.safeParse(input ?? {});
  if (parsed.success) return { value: parsed.data as z.output<S> };
  return { refusal: refuse(invalidBodyMessage(parsed.error.issues), 400) };
}

export async function workspaceZone(orgId: string): Promise<string> {
  return (await platform().orgs.get(orgId))?.time_zone || WORKSPACE_ZONE_UNSET;
}

export async function today(orgId: string, now = new Date()): Promise<Day> {
  return dayIn(now, await workspaceZone(orgId));
}

/** "3 Nov 2026" */
export const dayWords = (day: Day) => dayLabel(day, { day: "numeric", month: "short", year: "numeric" }, "en-GB");

/** "07:02 on 3 Nov", where the workspace is. */
export function timeWords(at: Date, timeZone: string): string {
  const time = new Intl.DateTimeFormat("en-GB", { timeZone, hour: "2-digit", minute: "2-digit" }).format(at);
  const date = new Intl.DateTimeFormat("en-GB", { timeZone, day: "numeric", month: "short" }).format(at);
  return `${time} on ${date}`;
}

/** The constraint a unique violation broke, or null for any other error. */
export function uniqueViolation(err: unknown): string | null {
  const e = err as { code?: string; constraint?: string };
  return e?.code === "23505" ? (e.constraint ?? "") : null;
}
export const isForeignKeyViolation = (err: unknown) => (err as { code?: string })?.code === "23503";
