// Default-exported Router. Mounted at
//   /api/v1/orgs/:slug/modules/core-search/
// with requireAuth + withTenant already applied by the platform.

import { Router } from "express";
import { z } from "zod";
import { placeLine, platform } from "@cobblr/platform-contract";
import { nearWithinBudget } from "./near-pass.js";

const router = Router({ mergeParams: true });

/** How long a search that found nothing may spend asking again by near words. */
const NEAR_BUDGET_MS = 3_000;
/** How many matching places bring what is kept in them. */
const KEPT_PLACES_MAX = 3;

const SearchQuery = z.object({
  // q is optional now — `tag=<name>` alone is a valid query ("show
  // me everything tagged `urgent`"). Still capped at 200 chars when
  // present.
  q: z.string().min(1).max(200).optional(),
  // Comma-separated list of kinds to scope to. Omit = search every
  // kind that's registered a list resolver.
  kinds: z.string().optional(),
  // Per-kind cap so a query that matches 10 000 parts doesn't
  // dominate the merged result. Total returned is at most
  // per_kind * #kinds. Client paginates by re-querying with a higher
  // per_kind when "Show more" is clicked on a specific kind.
  per_kind: z.coerce.number().int().min(1).max(50).default(10),
  // Skip this many of EACH kind: the next page of a search is the next
  // per_kind rows of every kind that had more.
  offset: z.coerce.number().int().min(0).max(5000).default(0),
  /** "1" with an offset: the next page of near matches, after a first page that answered `near`. */
  near: z.enum(["0", "1"]).default("0"),
  // Restrict to entities carrying this tag (case-insensitive), passed as
  // filter._tag. A kind whose resolver does not run it gets it reported
  // unapplied by the platform and is left out: it ignored the key and
  // answered with every record, so a tag nobody had still listed every
  // tag in the workspace (#7840).
  tag: z.string().min(1).max(80).optional(),
});

interface TenantReq {
  tenant: { org: { id: string }; role?: string };
  session?: { id: string };
}

router.get("/search", (req, res, next) => {
  void (async () => {
    const parsed = SearchQuery.safeParse(req.query);
    if (!parsed.success) {
      // Name the parameter that was wrong: every failure here used to say
      // "q is required", including a per_kind of 500 with q present.
      const first = parsed.error.issues[0];
      res.status(400).json({
        error: {
          code: "invalid_query",
          message: first ? `${first.path.join(".") || "query"}: ${first.message}` : "invalid query",
          details: parsed.error.issues,
        },
      });
      return;
    }
    const orgId = (req as unknown as TenantReq).tenant.org.id;
    // One share of the workspace's pool for the whole search: its fan-out was
    // in one, and what it reads around it (the kinds, the places, the paths)
    // was bounded by nothing, however many queries each starts (#9918).
    await platform().db.share(orgId, async () => {
      // The reader, so a field they may not read is neither shown nor matched.
      const tr = req as unknown as TenantReq;
      const viewer = { userId: tr.session?.id, role: tr.tenant.role };
      const { q, per_kind, tag, offset } = parsed.data;
      const nearPage = !!q && offset > 0 && parsed.data.near === "1";
      const kindsParam = parsed.data.kinds
        ?.split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      // A kind on its own is a browse of that kind ("pick a kind", the page
      // says); with no kind, no words and no tag there is nothing to ask.
      if (!q && !tag && !kindsParam?.length) {
        res.status(400).json({
          error: { code: "empty_query", message: "Supply at least one of ?q, ?tag or ?kinds" },
        });
        return;
      }

      // Discover the candidate kinds, for THIS workspace. listKinds() is the
      // process registry: base kinds only, every module whether or not this
      // workspace enabled it. A record in a named collection (a Bookshelf, a
      // Groceries list) lives under its own `<instance>:item` kind, which only
      // listKindsForOrg synthesizes, so searching the registry could never find
      // a book or a grocery while the page's own kind chips (org-aware) showed
      // both. list() returns { items: [] } for kinds without a list resolver,
      // so those fall out of kinds_searched naturally.
      // Only reads from here to the answer, so the workspace's kinds, instances
      // and field scopes are asked once for the search, not once per kind (#8898).
      const { candidateIds, perKindResults, near, kindsUnfinished } = await platform().entities.readingOnly(async () => {
        const allKinds = await platform().entities.listKindsForOrg(orgId);
        const candidateIds = kindsParam
          ? allKinds.filter((k) => kindsParam.includes(k.id)).map((k) => k.id)
          : allKinds.map((k) => k.id);

        const askKind = async (kind: string, near: boolean) => {
          // Search finds what was retired too: "where is my old drill" is a
          // question about something archived, and a search that cannot find
          // it lies by omission. Lists and views leave retired records out
          // unless asked; search asks, and ranks them below the live ones.
          const result = await platform().entities.list(orgId, kind, {
            q,
            limit: per_kind,
            offset,
            filter: tag ? { _tag: tag } : undefined,
            include_retired: true,
            ...(near ? { near: true } : {}),
          }, viewer);
          // `lists`: this kind can answer this search at all, so it is worth asking again.
          if (tag && result.unapplied?.some((p) => p.col === "_tag")) return { items: [], failed: false, total: undefined, lists: false };
          return { items: result.items.map((item) => ({ ...item, kind })), failed: result.failed === true, total: result.total, lists: !result.unlisted };
        };
        // Fan out within the workspace's pool, less two connections. Each kind's
        // list resolver is independent, but they share the workspace's pool (3
        // to 5 connections): every kind at once queued dozens behind it, and on
        // a busy server the ones at the back waited out the pool's own timeout
        // and came back failed, twelve kinds "couldn't be searched" in one
        // search (#7682). Three kinds at a time still held all five, and the
        // workspace's next request waited behind the search (#8966).
        // A resolver that throws comes back `failed`, and is NAMED in
        // `kinds_failed` rather than counted as "no matches": a search that could
        // not ask two kinds looked exactly like one that asked and found nothing,
        // for three weeks (#3824).
        let perKindResults = await platform().db.fanOut(orgId, candidateIds, (kind) => askKind(kind, nearPage));
        // Nothing found by the words as typed: ask once more with each long
        // word widened to any spelling one edit away ("hex blot" finds "Hex
        // bolt", #9624), inside a time budget so a typo never holds the
        // workspace. Only for a first page with words. A kind that failed stays
        // failed and named; it does not keep the others from being asked.
        // What the pass found is kept when its budget ends on a slow kind, and
        // a kind it could not finish is named with the failed ones: both used
        // to read as "nothing found" (#10250).
        let near = nearPage;
        let kindsUnfinished: string[] = [];
        if (q && offset === 0 && perKindResults.every((r) => r.items.length === 0)) {
          const again = candidateIds.filter((_, i) => !perKindResults[i]!.failed && perKindResults[i]!.lists);
          const pass = await nearWithinBudget(
            again,
            (kinds, each) => platform().db.fanOut(orgId, kinds, each),
            (kind) => askKind(kind, true),
            NEAR_BUDGET_MS,
          );
          kindsUnfinished = pass.unfinished;
          const late = new Set(pass.unfinished);
          perKindResults = perKindResults.map((exact, i) => {
            const kind = candidateIds[i]!;
            return late.has(kind) ? { ...exact, failed: true, total: undefined } : (pass.answered.get(kind) ?? exact);
          });
          near = perKindResults.some((r) => r.items.length > 0);
        }
        return { candidateIds, perKindResults, near, kindsUnfinished };
      });
      const kindsFailed = candidateIds.filter((_, i) => perKindResults[i]!.failed);
      const perKind = perKindResults.map((r) => r.items);

      // Interleave so callers don't see "all parts first, then all
      // tasks" — they see a fair mix. Round-robin across kinds.
      const merged: typeof perKind[number] = [];
      let idx = 0;
      while (true) {
        let pulled = 0;
        for (const list of perKind) {
          if (idx < list.length) {
            merged.push(list[idx]!);
            pulled++;
          }
        }
        if (pulled === 0) break;
        idx++;
      }

      // Live ones first, whatever kind; retired ones after, still found.
      const found = [...merged.filter((i) => i.retired !== true), ...merged.filter((i) => i.retired === true)];

      // A place that matched brings what is kept directly in it, right after
      // it: "garage shelf" found the shelf and not the tent pegs on it, so
      // "what's on the garage shelf" took a second search (#9624). One level,
      // the first few places, each read as this person may read it.
      const ordered: typeof found = [];
      const seen = new Set(found.map((i) => `${i.kind}:${i.id}`));
      let places = 0;
      for (const hit of found) {
        ordered.push(hit);
        if (!q || offset !== 0 || places >= KEPT_PLACES_MAX) continue;
        const inside = await platform().placement.contents({ orgId, container: { kind: hit.kind, id: hit.id } }).catch(() => []);
        if (!inside.length) continue;
        places++;
        for (const ref of inside.slice(0, per_kind)) {
          const key = `${ref.kind}:${ref.id}`;
          if (seen.has(key)) continue;
          const rec = await platform().entities.lookup(orgId, ref.kind, ref.id, viewer).catch(() => null);
          if (!rec) continue;
          seen.add(key);
          ordered.push({ ...(rec as unknown as typeof hit), kind: ref.kind, id: ref.id, kept_in: { kind: hit.kind, id: hit.id } } as typeof hit);
        }
      }

      // Where each one is, every step up ("Backpack, in Desk drawer"), read
      // from placement for every kind alike, so a thing inside another thing
      // answers "where is it" the same as one on a shelf.
      const paths = ordered.length
        ? await platform()
            .placement.pathsOf({ orgId, containees: ordered.map((i) => ({ kind: i.kind, id: i.id })) })
            .catch(() => new Map<string, never[]>())
        : new Map<string, never[]>();
      const ranked = ordered.map((i) => {
        const line = placeLine(paths.get(`${i.kind}:${i.id}`) ?? []);
        return line ? { ...i, where: line } : i;
      });

      res.json({
        q,
        // Found by near words, not the words as typed: the page says so
        // ("Showing near matches for …") so a person knows why these.
        ...(near ? { near: true } : {}),
        kinds_searched: candidateIds.filter((_, i) => perKind[i]!.length > 0),
        // Every kind actually asked, found or not. kinds_searched names only the
        // kinds that answered with something, so on a miss it was [] and an
        // assistant could not tell "looked everywhere, nothing" from "looked
        // nowhere" (the assistant audit, #6686).
        kinds_asked: candidateIds.filter((id) => !kindsFailed.includes(id)),
        kinds_failed: kindsFailed,
        // Those of kinds_failed that ran out of time rather than failing: the
        // same search asked again may well reach them.
        ...(kindsUnfinished.length ? { kinds_unfinished: kindsUnfinished } : {}),
        items: ranked,
        // A kind that filled its share may have more: ask again with
        // offset + per_kind. more_kinds names which, so a page can offer
        // "show more" on exactly the groups that have it.
        has_more: perKind.some((list) => list.length === per_kind),
        more_kinds: candidateIds.filter((_, i) => perKind[i]!.length === per_kind),
        // How many each kind holds in all, where its list could count them:
        // 2,033 resistors read "20 results, and more below" (#8657).
        totals: Object.fromEntries(
          candidateIds.flatMap((id, i) => {
            const t = perKindResults[i]!.total;
            return typeof t === "number" && Number.isFinite(t) ? [[id, t]] : [];
          }),
        ),
      });
    });
  })().catch(next);
});

// GET /search/kinds: the kinds a search can reach in this workspace, for a
// picker of kinds. Every kind the registry knows is not one search can list:
// a print job or an order's line has no list resolver, so a chip for it could
// only ever find nothing.
router.get("/search/kinds", (req, res, next) => {
  void (async () => {
    const orgId = (req as unknown as TenantReq).tenant.org.id;
    const all = await platform().entities.listKindsForOrg(orgId);
    const ok = await Promise.all(all.map((k) => platform().entities.listable(orgId, k.id)));
    res.json({
      items: all
        .filter((_, i) => ok[i])
        .map((k) => ({ id: k.id, display_name: k.display_name, display_name_plural: k.display_name_plural ?? null })),
    });
  })().catch(next);
});

export default router;
