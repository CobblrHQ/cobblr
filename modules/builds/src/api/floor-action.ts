// What every shop-floor action shares: reading its arguments, and answering a
// refusal with its sentence. The routes in ./jobs.ts run the same bodies.

import { ActionRefusal, isActionRefusal, platform, type ActionInvokeContext } from "@cobblr/platform-contract";
import type { Kysely } from "kysely";
import type { ZodTypeAny, z } from "zod";
import type { BuildsDB } from "../db.js";
import { findOperation, readJob, whoIs, type Job, type Who } from "../jobs.js";

type Args = Record<string, unknown>;
type Db = Kysely<BuildsDB>;
type Answer = { ok: true; summary: string; data?: unknown } | { ok: false; error: string };

export const str = (v: unknown): string => (typeof v === "string" ? v.trim() : typeof v === "number" ? String(v) : "");
/** A form hands a number over as text and an empty box as "". */
export const amount = (v: unknown): unknown => (v === "" || v === null ? undefined : typeof v === "string" && Number.isFinite(Number(v)) ? Number(v) : v);
export const yes = (v: unknown): unknown => (v === "true" ? true : v === "false" ? false : v === "" ? undefined : v);
const blankIsNone = (a: Args): Args => Object.fromEntries(Object.entries(a).filter(([, v]) => v !== "" && v !== undefined));

export function read<S extends ZodTypeAny>(schema: S, args: Args): z.output<S> {
  const got = schema.safeParse(blankIsNone(args));
  if (got.success) return got.data as z.output<S>;
  const first = got.error.issues[0]!;
  throw new ActionRefusal(`${first.path.join(" ") || "That"}: ${first.message}.`);
}

/** Register one handler; a refusal is its sentence, anything else is a crash the door reports. */
export function on(key: string, run: (ctx: ActionInvokeContext, a: Args, db: Db, who: Who) => Promise<Answer>): void {
  platform().actions.registerHandler(`builds.${key}`, async (ctx) => {
    try {
      const a = (ctx.args ?? {}) as Args;
      const db = (await platform().tenants.getDb(ctx.orgId)) as Db;
      return await run(ctx, a, db, await whoIs(ctx.orgId, ctx.userId, str(a.worker_id) || null, a.worker_session));
    } catch (e) {
      if (isActionRefusal(e)) return { ok: false, error: e.message };
      throw e;
    }
  });
}

export const operationOf = (job: Job, named: unknown) => findOperation(job.operations, named);
export async function jobHere(db: Db, id: string): Promise<Job> {
  const job = await readJob(db, id);
  if (!job) throw new ActionRefusal("That job is not here.");
  return job;
}
