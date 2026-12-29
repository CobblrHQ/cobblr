// The second net behind the row policies (record-access-sql.ts). What Cobblr
// keeps outside the workspace's own database (activity, deleted records,
// pairings, notifications) carries record ids and sometimes names, and no
// policy covers it. So every answer is read once on its way out: an entry
// about a hidden record is dropped, and an entry that only mentions one keeps
// its numbers and loses the mention.
import type { Request, Response } from "express";
import { parseCsv } from "./field-scope-projection.js";
import { csvCellAsWritten } from "@cobblr/platform-contract/csv";
import { hiddenFromThisRequest, hiddenCandidates, privateListsOn } from "./record-access.js";

const GONE = Symbol("about a hidden record");
export const RESTRICTED_WORD = "Something you can't open";
const ID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const SAYS_WHICH = /(^|_)(name|title|label|subtitle|description|notes?|summary|text|message|reason|context|prompt|body|details?|sku|serial(_number)?|part_number|number|code|filename)$/i;
const snake = (k: string) => k.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();

const names = (s: string, hidden: ReadonlySet<string>) => {
  if (s.length < 36) return false;
  for (const m of s.matchAll(ID)) if (hidden.has(m[0].toLowerCase())) return true;
  return false;
};
const isHidden = (v: unknown, hidden: ReadonlySet<string>): boolean => typeof v === "string" && (hidden.has(v) || (v.length === 36 && hidden.has(v.toLowerCase())));
const plain = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v) && !(v instanceof Date) && !Buffer.isBuffer(v);

function strip(v: unknown, hidden: ReadonlySet<string>, depth: number): unknown {
  if (depth > 24) return v;
  if (typeof v === "string" && (hidden.has(v) || (v.includes(":") && hidden.has(v.split(":")[0]!)))) return GONE;
  if (typeof v === "string") return names(v, hidden) ? (isHidden(v, hidden) ? GONE : null) : v;
  if (Array.isArray(v)) return v.map((x) => strip(x, hidden, depth + 1)).filter((x) => x !== GONE);
  if (!plain(v)) return v;
  // An object with its own toJSON answers as what it serialises to.
  if (typeof v.toJSON === "function") return strip((v.toJSON as () => unknown)(), hidden, depth + 1);
  const keys = new Map(Object.keys(v).map((k) => [snake(k), k]));
  const about = [...keys].some(([k, raw]) => {
    const value = v[raw];
    if (typeof value === "string" && (k === "id" || k === "kind" || k === "instance" || k === "instance_name" || k === "entity_kind") && hidden.has(value.split(":")[0]!)) return true;
    if (k === "target_id" && keys.has("target_kind") && v[keys.get("target_kind")!] === "instance" && typeof value === "string" && hidden.has(value.split(":").at(-1)!)) return true;
    if (!isHidden(value, hidden)) return false;
    if (k === "id" || k === "entity_id" || k === "record_id") return true;
    return k === "source_id" && keys.has("source_module") && keys.has("source_type");
  });
  if (about) return GONE;
  const mentions = [...keys.values()].some((raw) => isHidden(v[raw], hidden));
  const references = [...keys].filter(([k, raw]) => k.endsWith("_id") && isHidden(v[raw], hidden)).map(([k]) => k.slice(0, -3));
  const out: Record<string, unknown> = {};
  for (const [k, x] of Object.entries(v)) {
    if (hidden.has(k)) continue;
    const key = snake(k);
    if (mentions && (/(^|_)(url|href|link|path)$/.test(key) || references.some((stem) =>
      key === `${stem}_kind` || key === `${stem}_type` || key === `${stem}_module`))) {
      out[k] = null;
      continue;
    }
    if (mentions && typeof x === "string" && SAYS_WHICH.test(snake(k))) {
      out[k] = RESTRICTED_WORD;
      continue;
    }
    const kept = strip(x, hidden, depth + 1);
    out[k] = kept === GONE ? null : kept;
  }
  return out;
}

/** The body without the hidden records, or null when it was about one. */
export function withoutHiddenRecords(body: unknown, hidden: ReadonlySet<string>): { body: unknown } | null {
  if (hidden.size === 0) return { body };
  const kept = strip(body, hidden, 0);
  return kept === GONE ? null : { body: kept };
}

/** A CSV without the rows that name a hidden record. */
export function csvWithoutHiddenRecords(text: string, hidden: ReadonlySet<string>): string {
  if (!hidden.size) return text;
  const bom = text.startsWith("\uFEFF");
  const rows = parseCsv(bom ? text.slice(1) : text);
  const headers = rows[0];
  if (!headers) return text;
  if (new Set(headers.map(snake)).size !== headers.length) {
    const keep = rows.filter((row, i) => i === 0 || !row.some((cell) => names(cell, hidden) || hidden.has(cell)));
    if (keep.length === rows.length) return text;
    const eol = text.includes("\r\n") ? "\r\n" : "\n";
    return (bom ? "\uFEFF" : "") + keep.map((row) => row.map(csvCellAsWritten).join(",")).join(eol) + eol;
  }
  let changed = false;
  const keep = [headers];
  for (const row of rows.slice(1)) {
    const original = Object.fromEntries(headers.map((key, i) => [key, row[i] ?? ""]));
    const kept = withoutHiddenRecords(original, hidden);
    if (!kept) { changed = true; continue; }
    const body = kept.body as Record<string, unknown>;
    const cells = headers.map((key) => String(body[key] ?? ""));
    if (cells.some((cell, i) => cell !== row[i])) changed = true;
    keep.push(cells);
  }
  if (!changed) return text;
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  return (bom ? "\uFEFF" : "") + keep.map((r) => r.map(csvCellAsWritten).join(",")).join(eol) + eol;
}

export const RECORD_NOT_HERE = { error: { code: "not_found", message: "That record is not here." } };

export async function withholdHiddenRecords(req: Request, res: Response): Promise<boolean> {
  const hidden = await hiddenFromThisRequest(req.tenant!.org.id);
  const lists = await privateListsOn(req.tenant!.org.id);
  if (!lists && hidden.size === 0) return false;
  if (lists && addressesHiddenList(req.originalUrl, hidden)) {
    res.status(404).json(RECORD_NOT_HERE);
    return true;
  }
  const json = res.json.bind(res);
  res.json = ((body: unknown) => {
    if (!lists) {
      const kept = withoutHiddenRecords(body, hidden);
      if (kept) return json(kept.body);
      res.status(404);
      return json(RECORD_NOT_HERE);
    }
    void hiddenCandidates(req.tenant!.org.id, responseRecordIds(body)).then((denied) => {
      const kept = withoutHiddenRecords(body, new Set([...hidden, ...denied]));
      if (kept) json(kept.body);
      else { res.status(404); json(RECORD_NOT_HERE); }
    }).catch((error: Error) => res.destroy(error));
    return res;
  }) as typeof res.json;
  const send = res.send.bind(res);
  res.send = ((body: unknown) => {
    if (!/text\/csv/i.test(String(res.getHeader("Content-Type") ?? "")) || !(typeof body === "string" || Buffer.isBuffer(body))) return send(body);
    const csv = Buffer.isBuffer(body) ? body.toString("utf8") : body;
    if (!lists) return send(csvWithoutHiddenRecords(csv, hidden));
    void hiddenCandidates(req.tenant!.org.id, responseRecordIds(parseCsv(csv))).then((denied) => {
      send(csvWithoutHiddenRecords(csv, new Set([...hidden, ...denied])));
    }).catch((error: Error) => res.destroy(error));
    return res;
  }) as typeof res.send;
  return false;
}

/** Only ids in the answer need membership checks; private list size is irrelevant. */
export function responseRecordIds(body: unknown): string[] {
  const ids = new Set<string>();
  const visit = (value: unknown, depth: number, identifier = false): void => {
    if (depth > 24) return;
    if (typeof value === "string") {
      for (const match of value.matchAll(ID)) ids.add(match[0].toLowerCase());
      if (identifier) ids.add(value);
    } else if (Array.isArray(value)) value.forEach((item) => visit(item, depth + 1, identifier));
    else if (plain(value)) {
      if (typeof value.toJSON === "function") visit((value.toJSON as () => unknown)(), depth + 1);
      else for (const [key, item] of Object.entries(value)) {
        for (const match of key.matchAll(ID)) ids.add(match[0].toLowerCase());
        visit(item, depth + 1, /(^|_)(ids?|kinds?|instance|instance_name)$/.test(snake(key)));
      }
    }
  };
  visit(body, 0);
  return [...ids];
}

export function addressesHiddenList(url: string, hidden: ReadonlySet<string>): boolean {
  let segments: string[];
  try { segments = url.split("?")[0]!.split("/").map((segment) => decodeURIComponent(segment)); }
  catch { return false; }
  const orgs = segments.indexOf("orgs");
  const path = orgs < 0 ? segments : segments.slice(orgs + 2);
  if (path[0] === "instances" && hidden.has(path[1] ?? "")) return true;
  return path.some((part) => (part.includes(":") && hidden.has(part.split(":")[0]!)) || (/^[0-9a-f-]{36}$/i.test(part) && hidden.has(part.toLowerCase())));
}

export function withheldDeferredNoticeIds(rows: readonly { id: string; notification_id: string; entity_id: string | null; access_subjects?: readonly string[] }[], denied: ReadonlySet<string>, held: ReadonlySet<string>): Set<string> {
  return new Set(rows.filter((row) => [row.notification_id, row.entity_id, ...(row.access_subjects ?? [])].some((id) => !!id && (denied.has(id) || held.has(id)))).map((row) => row.id));
}
