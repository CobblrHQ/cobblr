// "What happened here" (#10067): one reader joins a record's history lines,
// what each module knows about it, and where the messages went, newest first,
// grouped by what set them off. No model writes any of it. History lines are
// read through activity-feed.ts, the same as GET /activity, and only the
// reader's own messages are ever selected.
//
// Statements for a page, whatever its length: the record's lines (1), other
// lines of the same chains (1), the reader's messages (1), then the feed's own
// batched naming of those lines, and each module source's. Never one per line.
import { sql } from "kysely";
import type { Because, StoryItem } from "@cobblr/platform-contract/story";
import { meta } from "../db/meta.js";
import { presentLines, withoutOthersAddresses, type FeedReader } from "./activity-feed.js";
import { IMPORT_ROW, isOperatorOnlyAction, type ActivityEntry } from "./activity.js";
import { hiddenCandidates } from "./record-access.js";
import { hiddenForRows } from "./readable-history.js";
import { storySourcesFor } from "./story-sources.js";
import { historyLine, inChains, messageLine, type StoryLine } from "./story-words.js";

export interface StoryRequest {
  reader: FeedReader;
  /** One record, or one chain (a "Why?"). */
  of: { module: string; entityType: string; entityId: string } | { chainId: string };
  from: Date;
  to: Date;
  limit: number;
  /** A sandbox's history starts at its hand-over. */
  fromId?: number | null;
}

const COLUMNS = ["id", "user_id", "module_name", "action", "entity_type", "entity_id", "diff", "auth_method", "api_token_id", "via_kind", "via_label", "occurred_at", "because", "chain_id"] as const;

function lines(req: StoryRequest) {
  let q = meta.selectFrom("activity_log").select(COLUMNS).where("org_id", "=", req.reader.org.id);
  if (req.fromId != null) q = q.where("id", ">=", req.fromId);
  return q.orderBy("occurred_at", "desc").orderBy("id", "desc").limit(req.limit);
}

function inWindow(req: StoryRequest, ids?: string[]) {
  return sql<boolean>`((because->'chains' is null and occurred_at >= ${req.from} and occurred_at <= ${req.to})
    or exists (select 1 from jsonb_array_elements(coalesce(because->'chains', '[]'::jsonb)) occurrence
      where ${ids ? sql`(occurrence->>'id' = any(${ids}::text[]) or because->>'fromChain' = any(${ids}::text[]))` : sql`true`} and (occurrence->>'at')::timestamptz >= ${req.from} and (occurrence->>'at')::timestamptz <= ${req.to}))`;
}

function matchingChains(ids: string[]) {
  return sql<boolean>`((because->'chains' is null and chain_id = any(${ids}::text[]))
    or because->>'fromChain' = any(${ids}::text[])
    or (${sql.join(ids.map((id) => sql`because->'chains' @> ${JSON.stringify([{ id }])}::jsonb`), sql` or `)}))`;
}

function occurrences(row: { because: unknown; chain_id: string | null; occurred_at: Date | string }, req: StoryRequest): Array<{ id: string | null; at: string }> {
  const reason = row.because as Because | null;
  return (reason?.chains ?? [{ id: row.chain_id, at: reason?.lastAt ?? new Date(row.occurred_at).toISOString() }])
    .filter((occurrence) => Date.parse(occurrence.at) >= req.from.getTime() && Date.parse(occurrence.at) <= req.to.getTime());
}

export async function story(req: StoryRequest): Promise<{ items: StoryLine[]; truncated: boolean; empty?: string }> {
  req = { ...req, limit: Math.min(100, Math.max(1, req.limit)) };
  const record = "entityId" in req.of ? req.of : null;
  const chain = "chainId" in req.of ? req.of.chainId : null;

  // A story's lines carry no record id, so the net on every answer (record-access-response.ts) cannot see whom
  // they are about: what this reader may not open is left out here, line by line and message by message.
  const readable = async <T>(rows: T[], about: (row: T) => Array<string | null | undefined>): Promise<T[]> => {
    const hidden = await hiddenCandidates(req.reader.org.id, [...new Set(rows.flatMap(about).filter((id): id is string => !!id))]);
    return hidden.size ? rows.filter((row) => !about(row).some((id) => !!id && hidden.has(id))) : rows;
  };
  if (record && !(await readable([record], (r) => [r.entityId])).length) return { items: [], truncated: false, empty: "Nothing to show here." };

  // history-raw: every row is presented by presentLines before it is said.
  const own = record
    ? await lines(req).where("module_name", "=", record.module).where("entity_type", "=", record.entityType).where("entity_id", "=", record.entityId)
        // A line counted again since still belongs to the window it was last seen in.
        .where(inWindow(req))
        .execute()
    : await lines(req).where(matchingChains([chain!])).where(inWindow(req, [chain!])).where(sql<boolean>`coalesce(diff->>${IMPORT_ROW}, '') <> 'true'`).execute();

  const items: StoryItem[] = [];
  if (record) {
    const [hidden] = await hiddenForRows(req.reader.org.id, { userId: req.reader.userId, role: req.reader.role },
      [{ module_name: record.module, entity_type: record.entityType, kind: `${record.module}:${record.entityType}`, diff: {} }]);
    // A module's prewritten sentences cannot redact a field out of prose.
    const sources = hidden?.size ? [] : storySourcesFor(`${record.module}:${record.entityType}`);
    const read = await Promise.all(sources.map((s) => s.read({ orgId: req.reader.org.id, ref: record, from: req.from, to: req.to, limit: req.limit, viewer: { userId: req.reader.userId, role: req.reader.role } }).catch((err): StoryItem[] => {
      console.error(`[story] source ${s.id} failed:`, (err as Error).message);
      return [{ at: req.to.toISOString(), said: "Part of this could not be read just now." }];
    })));
    items.push(...read.flat());
  }

  const rowsById = new Map((await readable(own, (row) => [row.entity_id])).map((row) => [row.id, row]));
  const chains = new Set<string>();
  const aliases = new Map<string, string>();
  const remember = (initial = false) => {
    for (const row of rowsById.values()) {
      if (initial && record) {
        for (const occurrence of occurrences(row, req)) if (occurrence.id) chains.add(occurrence.id);
      } else if (!(row.because as Because | null)?.chains && row.chain_id) chains.add(row.chain_id);
      const earlier = (row.because as { fromChain?: unknown } | null)?.fromChain;
      if (typeof earlier === "string") {
        const occurrencesHere = occurrences(row, req);
        const target = occurrencesHere.find((occurrence) => occurrence.id && chains.has(occurrence.id))?.id
          ?? occurrencesHere.at(-1)?.id;
        if (target) { chains.add(earlier); chains.add(target); aliases.set(earlier, target); }
      }
    }
  };
  remember(true);
  for (const item of items) if (item.chainId) chains.add(item.chainId);
  if (chain) chains.add(chain);
  // Two bounded joins cover a gathered card and the earlier starts it names.
  // history-raw: every joined row still goes through presentLines below.
  for (let pass = 0; pass < 2 && chains.size; pass++) {
    let joining = lines(req);
    joining = joining.where(inWindow(req, [...chains]));
    const joined = await joining.where(matchingChains([...chains])).where("id", "not in", [...rowsById.keys()].length ? [...rowsById.keys()] : [0]).execute();
    for (const row of await readable(joined, (row) => [row.entity_id])) rowsById.set(row.id, row);
    remember();
    if (!joined.length) break;
  }
  const rows = [...rowsById.values()].filter((r) => !isOperatorOnlyAction(r.action)) as ActivityEntry[];
  const oneChain = (id: string | null): string | null => {
    const seen = new Set<string>();
    while (id && aliases.has(id) && !seen.has(id)) { seen.add(id); id = aliases.get(id)!; }
    return id;
  };

  const told = await readable(await meta.selectFrom("notifications")
    .select(["id", "entity_id", "access_subjects", "message", "chain_id", "origins", "delivered_via", "outcomes", "created_at", "link_url"])
    .where("org_id", "=", req.reader.org.id)
    // Only ever the reader's own: another person's message is never read.
    .where("user_id", "=", req.reader.userId)
    .where("created_at", ">=", req.from).where("created_at", "<=", req.to)
    .where((eb) => eb.or([
      ...[...chains].map((id) => sql<boolean>`origins @> ${JSON.stringify([{ chainId: id }])}::jsonb`),
      ...(record ? [sql<boolean>`origins @> ${JSON.stringify([{ ref: record }])}::jsonb`] : []),
      ...(chains.size ? [eb("chain_id", "in", [...chains])] : []),
      record
        ? eb.and([eb("module_name", "=", record.module), eb("entity_type", "=", record.entityType), eb("entity_id", "=", record.entityId), eb("created_at", ">=", req.from), eb("created_at", "<=", req.to)])
        : eb("chain_id", "=", chain!),
    ]))
    .orderBy("created_at", "desc")
    .limit(req.limit)
    .execute(), (m) => [m.id, m.entity_id, ...(m.access_subjects ?? [])]);

  const said = await presentLines(req.reader, rows, null);
  const out: StoryLine[] = [
    ...said.flatMap((e) => {
      const row = rowsById.get(e.id)!;
      return occurrences(row, req).filter((occurrence) => !occurrence.id || chains.has(occurrence.id))
        .map((occurrence) => historyLine({ ...e, chain_id: occurrence.id, occurred_at: occurrence.at,
          because: e.because ? { ...e.because, lastAt: occurrence.at } : null } as Parameters<typeof historyLine>[0]));
    }),
    ...items.map((i): StoryLine => ({ at: i.at, said: i.said, why: i.why ?? null, led_to: [], chain_id: i.chainId ?? null, from: "module", entry_id: null, times: i.times ?? 1 })),
    ...told.flatMap((m) => {
      const origins = m.origins?.filter((origin) => (origin.chainId && chains.has(origin.chainId)) ||
        (record && origin.ref?.module === record.module && origin.ref.entityType === record.entityType && origin.ref.entityId === record.entityId));
      const matching = origins?.length ? origins : [null];
      const perChain = new Map(matching.map((origin) => [origin?.chainId ?? m.chain_id, origin] as const));
      const href = m.link_url?.startsWith("/") && !m.link_url.startsWith("//")
        ? m.link_url.startsWith("/w/") ? m.link_url : `/w/${encodeURIComponent(req.reader.org.slug)}${m.link_url}` : null;
      return [...perChain.values()].map((origin) => messageLine({ ...m, chain_id: origin?.chainId ?? m.chain_id, href }));
    }),
  ];
  const visible = await withoutOthersAddresses(req.reader, inChains(out.map((line) => ({ ...line, chain_id: oneChain(line.chain_id) }))).slice(0, req.limit));
  return {
    items: visible,
    ...(!visible.length ? { empty: `No readable history was recorded between ${req.from.toISOString()} and ${req.to.toISOString()}. Readings, rules, changes and delivery decisions would appear here when recorded. Earlier decisions cannot be reconstructed.` } : {}),
    truncated: own.length === req.limit || out.length > req.limit,
  };
}
