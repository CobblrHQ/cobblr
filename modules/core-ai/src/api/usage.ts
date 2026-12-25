// /api/v1/orgs/:slug/modules/core-ai/usage — call audit log + spend
// summary. Two endpoints:
//   GET /calls            — recent call audit rows
//   GET /summary           — this-month spend rollup (by capability + provider)

import { Router } from "express";
import { sql, type Kysely } from "kysely";
import { tenantDb, type CoreAiDB } from "../db.js";
import { asyncHandler } from "./util.js";

export const usageRouter = Router({ mergeParams: true });

usageRouter.get(
  "/calls",
  asyncHandler(async (req, res) => {
    const db = tenantDb(req);
    const limit = Math.min(parseInt(String(req.query.limit ?? "50"), 10) || 50, 200);
    const rows = await db
      .selectFrom("core_ai_calls")
      .selectAll()
      .orderBy("invoked_at", "desc")
      .limit(limit)
      .execute();
    res.json({ items: rows });
  }),
);

interface SummaryRow {
  capability: string;
  provider_id: string;
  calls: string | number;
  cached_calls: string | number;
  total_cost_cents: string | number | null;
  total_duration_ms: string | number | null;
  failed: string | number;
  /** Prompt tokens sent fresh, read from the prompt cache and written to it
   *  (#5319): what the page turns into "N% of the prompt from the cache". */
  input_tokens: string | number | null;
  cache_read_tokens: string | number | null;
  cache_write_tokens: string | number | null;
}

/** Whether what Cobb suggested was wanted, in counts and never in words. A
 *  card still waiting, or one a newer card replaced, is neither yes nor no. */
export async function howCobbDid(db: Kysely<CoreAiDB>, since: Date): Promise<CobbCounts> {
  const [cards, writes, commands] = await Promise.all([
    db
      .selectFrom("core_ai_offers")
      .select([sql<string>`count(*) filter (where status in ('confirmed', 'failed'))`.as("agreed"), sql<string>`count(*) filter (where status = 'cancelled')`.as("refused")])
      .where("made_at", ">=", since)
      .executeTakeFirstOrThrow(),
    db
      .selectFrom("core_ai_chat_writes")
      .select([sql<string>`count(*)`.as("applied"), sql<string>`count(*) filter (where undone_at is not null)`.as("undone")])
      .where("created_at", ">=", since)
      .where("auto_applied", "=", true)
      .where("undo_of", "is", null)
      .executeTakeFirstOrThrow(),
    db
      .selectFrom("core_ai_command_runs")
      .select(sql<string>`count(*)`.as("n"))
      .where("created_at", ">=", since)
      .where("status", "=", "done")
      .executeTakeFirstOrThrow(),
  ]);
  return { agreed: Number(cards.agreed), refused: Number(cards.refused), applied_alone: Number(writes.applied), taken_back: Number(writes.undone), without_ai: Number(commands.n) };
}

export interface CobbCounts {
  agreed: number;
  refused: number;
  applied_alone: number;
  taken_back: number;
  without_ai: number;
}

usageRouter.get(
  "/summary",
  asyncHandler(async (req, res) => {
    const db = tenantDb(req);
    const since = new Date();
    since.setDate(1);
    since.setHours(0, 0, 0, 0);
    const rows = (await db
      .selectFrom("core_ai_calls")
      .select([
        "capability",
        "provider_id",
        sql<number>`count(*)`.as("calls"),
        sql<number>`count(*) filter (where cached)`.as("cached_calls"),
        sql<number>`sum(cost_cents)`.as("total_cost_cents"),
        sql<number>`sum(duration_ms)`.as("total_duration_ms"),
        sql<number>`count(*) filter (where ok = false)`.as("failed"),
        sql<number>`sum(input_tokens)`.as("input_tokens"),
        sql<number>`sum(cache_read_tokens)`.as("cache_read_tokens"),
        sql<number>`sum(cache_write_tokens)`.as("cache_write_tokens"),
      ])
      .where("invoked_at", ">=", since)
      .groupBy(["capability", "provider_id"])
      .execute()) as unknown as SummaryRow[];
    res.json({ since: since.toISOString(), items: rows, cobb: await howCobbDid(db, since) });
  }),
);
