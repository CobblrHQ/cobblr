// GET /:slug/what-happened (#10067): a record and a time window, or one chain.
import type { RequestHandler } from "express";
import type { FeedReader } from "../platform/activity-feed.js";
import { baseKindOf } from "../platform/entities.js";
import { readFilters, positiveInt, UnusableFilter } from "../platform/list-filters.js";
import { handedOverId, sandboxEnabled } from "../platform/try-sandbox.js";
import { story, type StoryRequest } from "../platform/story.js";

const DAY = 86_400_000;

function when(name: string, value: string | undefined, fallback: number): Date {
  if (value === undefined) return new Date(fallback);
  // A bare date is that whole day: "to=2026-01-02" includes it.
  const at = Date.parse(/^\d{4}-\d{2}-\d{2}$/.test(value) && name === "to" ? `${value}T23:59:59.999Z` : value);
  if (Number.isNaN(at)) throw new UnusableFilter(`"${name}" is a date or a time, like 2026-01-31 or 2026-01-31T14:00:00Z.`);
  return new Date(at);
}

export const whatHappened: RequestHandler = async (req, res, next) => {
  try {
    const q = readFilters(req.query as Record<string, unknown>, ["kind", "id", "chain", "from", "to", "limit"] as const);
    const orgId = req.tenant!.org.id;
    let of: StoryRequest["of"];
    if (q.chain) of = { chainId: q.chain };
    else {
      if (!q.kind || !q.id) throw new UnusableFilter("Say which record (kind and id), or which chain.");
      const [module, entityType] = (await baseKindOf(orgId, q.kind)).split(":");
      if (!module || !entityType) throw new UnusableFilter(`There is no record kind "${q.kind}" here.`);
      of = { module, entityType, entityId: q.id };
    }
    const to = when("to", q.to, Date.now() + 60_000);
    const reader: FeedReader = { org: req.tenant!.org, db: req.tenant!.db, userId: req.session!.id, role: req.tenant!.role };
    res.json(await story({
      reader, of, to,
      from: when("from", q.from, q.chain ? 0 : to.getTime() - 7 * DAY),
      limit: Math.min(positiveInt("limit", q.limit) ?? 50, 100),
      fromId: sandboxEnabled() ? await handedOverId(orgId) : null,
    }));
  } catch (err) {
    if (err instanceof UnusableFilter) res.status(400).json({ error: { code: "bad_filter", message: err.message } });
    else next(err);
  }
};
