import { resolveKind } from "../platform/entities.js";
import { apiFetch, selfOrigin } from "@cobblr/platform-contract/self-api";

const INTERNAL_API = selfOrigin();

type Field = { name: string; type: string; display_label?: string; field_role?: string | null };
type Read = <T>(path: string) => Promise<T | null>;

/** One source the feed is made of, read over the api as the caller. Under View
 *  as the caller is the operator and the member is named by X-Impersonation, so
 *  it is forwarded: without it every read is the operator's, who is no member of
 *  the workspace, each is refused, and the feed reads as nothing (#9274). */
export async function readAs<T>(path: string, token: string, viewing: string | undefined, failed?: () => void): Promise<T | null> {
  try {
    const res = await apiFetch(`${INTERNAL_API}/api/v1${path}`, {
      headers: { Authorization: `Bearer ${token}`, ...(viewing ? { "X-Impersonation": viewing } : {}) },
    });
    if (!res.ok) {
      // A module that is off (409), not mounted (404, 501) or a read this person
      // may not make (401, 403) has nothing to say. A 5xx is a part that broke:
      // the feed names it rather than reading as "all clear".
      if (res.status >= 500) failed?.();
      return null;
    }
    return (await res.json()) as T;
  } catch {
    failed?.();
    return null;
  }
}

/** The most pages of one collection the feed reads (25 x 200 = 5,000 records).
 *  Past it the answer says it was cut; it is never silently the first page. */
export const ATTENTION_PAGE_BUDGET = 25;

export async function readAttentionCollection(orgId: string, slug: string, inst: { instance_name: string; is_default: boolean }, limit: number, read: Read, pageBudget = ATTENTION_PAGE_BUDGET) {
  type Page = { items: Array<Record<string, unknown>>; next_cursor?: string | null };
  const base = `/orgs/${slug}/instances/${encodeURIComponent(inst.instance_name)}/items?limit=${limit}`;
  const first = await read<Page>(base);
  const rowsOf = [...(first?.items ?? [])];
  if (rowsOf.length === 0) return null;
  // Every page, so a record that sorts last by name is read like the first.
  let cursor = first?.next_cursor ?? null;
  let partial = false;
  for (let pages = 1; cursor; pages++) {
    if (pages >= pageBudget) { partial = true; break; }
    const next = await read<Page>(`${base}&cursor=${encodeURIComponent(cursor)}`);
    if (!next) { partial = true; break; }
    rowsOf.push(...next.items);
    cursor = next.next_cursor ?? null;
  }
  // A default collection uses its registered kind, not the instance alias.
  const recordKind = inst.is_default
    ? (await resolveKind(orgId, `${inst.instance_name}:item`).catch(() => ({ base: `${inst.instance_name}:item` }))).base
    : `${inst.instance_name}:item`;
  const defs = await read<{ items: Field[] }>(`/orgs/${slug}/field-defs?kind=${encodeURIComponent(recordKind)}&effective=1`);
  return { recordKind, rowsOf, defs, ...(partial ? { partial: true as const } : {}) };
}
