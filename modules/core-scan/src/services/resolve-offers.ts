// An offer to install a table is judged against the workspace as it is NOW,
// on the way out, never against the workspace as it was when the row was
// matched.
//
// A pending item's candidates are written at match time. One that fits a
// flagship bundle the workspace has not installed carries
// `bundle_external_id`: an offer, "install Yarn and add it there". Nothing
// re-read those against the workspace's current installs, so once Yarn WAS
// installed (from the offer itself, or from Bundles) every other pending row
// that had fitted it still said "Install & add", the dashboard still said "1
// looks like Yarn: install", Waiting to file still said "Create Yarn & file
// all 1", and the planners still planned an install (#2919). The table
// existed, with a record in it, one nav entry over.
//
// One rule, read time, every surface: a candidate carrying an offer whose
// table now exists live becomes a filing into that table. "Exists" is the
// matchmaker's own duplicate rule (assembleMergedMenu drops a bundle entry
// that duplicates a live table by module::instance key OR by display label),
// so the reader and the router can never disagree about whether an offer
// stands. Like the composed title, this is derived, never stored: the row
// keeps what the match wrote, and an uninstall puts the offer back by itself.
//
// The materialize door also rewrites the rows that named its bundle, so a
// row is right even to a reader that forgets to compose; the read-time rule
// is the one that must hold (a bundle installed from the Bundles page runs no
// such rewrite).

// The other half of the same rule: a candidate that names a list with NO offer
// on it is a promise that the list is here. A list can go after the match (its
// app removed, the list deleted), and the match itself once routed onto an
// uninstalled app's list without saying so, and the card then said "Add to
// Components" over "No instance 'component-packages'" (#10073). So a candidate,
// or a person's own pick, whose list is not here is judged on the way out too:
// the list of that name the workspace does have, else the app that would make
// it (an offer again, "Turn on ..."), else nothing, with the module's own list
// standing in so the row always has somewhere it can really go.

import { platform } from "@cobblr/platform-contract";
import { DESTINATION_KEY, storedDestinationOf } from "@cobblr/platform-contract/scan-triage";
import { scanTargetsRegistered } from "./scan-target.js";

/** A table the workspace has, as the resolver needs it. */
export interface LiveTable {
  module: string;
  /** Null for a module's default table. */
  instance: string | null;
  label: string;
  /** The kind its records are, when the reader knows it. */
  kind?: string;
}

/** A list an app the workspace could turn on would make. */
export interface OfferedTable {
  module: string;
  instance: string | null;
  kind: string;
  label: string;
  bundle_external_id: string;
}

/** The workspace's tables could not be read. Told apart from a workspace with
 *  none, because only a real reading may say a list is gone. */
export const TABLES_UNREAD: LiveTable[] = Object.freeze([]) as unknown as LiveTable[];

/** The fields of a candidate this rule reads and rewrites. Structural, so
 *  the same function serves the matchmaker's candidates, the rows' stored
 *  jsonb and the planners' shapes without a cast each. */
export interface OfferLike {
  module: string;
  instance: string | null;
  label: string;
  bundle_external_id?: string;
}

const key = (module: string, instance: string | null | undefined) => `${module}::${instance ?? ""}`;
const norm = (s: string) => s.trim().toLowerCase();

/** The live table an offer's bundle now has in this workspace, or null while
 *  it is still an offer. Same two tests the matchmaker uses to drop a bundle
 *  entry that duplicates a live table. */
export function liveTableForOffer(offer: OfferLike, live: LiveTable[]): LiveTable | null {
  if (!offer.bundle_external_id) return null;
  const k = key(offer.module, offer.instance);
  const byKey = live.find((t) => key(t.module, t.instance) === k);
  if (byKey) return byKey;
  const label = norm(offer.label);
  if (!label) return null;
  return live.find((t) => norm(t.label) === label) ?? null;
}

/** The candidate as the workspace should see it now: an offer whose table
 *  exists becomes a filing into that table (its live module, instance and
 *  label, the offer gone); anything else is returned as is, the same object. */
export function resolveOffer<C extends OfferLike>(c: C, live: LiveTable[]): C {
  const t = liveTableForOffer(c, live);
  if (!t) return c;
  return filedAs(c, t);
}

/** `c` as a filing into the table `t`. Its kind is the table's: a stale one
 *  asked the filing door for a kind the workspace does not have. */
function filedAs<C extends OfferLike>(c: C, t: LiveTable): C {
  const { bundle_external_id: _offer, ...rest } = c;
  const kind = t.kind ?? (t.instance ? `${t.instance}:item` : undefined);
  return { ...rest, module: t.module, instance: t.instance, label: t.label, ...(kind ? { kind } : {}) } as C;
}

export function resolveOffers<C extends OfferLike>(candidates: C[], live: LiveTable[]): C[] {
  if (!live.length || !candidates.some((c) => c.bundle_external_id)) return candidates;
  return candidates.map((c) => resolveOffer(c, live));
}

/** What a named list turns out to be: here (perhaps under another module),
 *  something an app would make, or gone. */
type Standing = { is: "here" } | { is: "moved"; to: LiveTable } | { is: "offer"; by: OfferedTable } | { is: "gone" };

function standingOf(c: { module: string; instance?: string | null; label?: string | null }, live: LiveTable[], offers: readonly OfferedTable[]): Standing {
  // A module's own list is the module's: whether it is on is the module
  // state's question, asked by the row state and the filing door.
  if (!c.instance || c.instance === c.module) return { is: "here" };
  // A list's name is used once in a workspace, whatever module holds it.
  const named = live.find((t) => t.instance === c.instance);
  if (named) return named.module === c.module ? { is: "here" } : { is: "moved", to: named };
  const label = norm(c.label ?? "");
  const alike = label ? live.find((t) => norm(t.label) === label) : undefined;
  if (alike) return { is: "moved", to: alike };
  const by = offers.find((o) => o.module === c.module && o.instance === c.instance) ?? offers.find((o) => o.instance === c.instance);
  return by ? { is: "offer", by } : { is: "gone" };
}

/** Whether `want` names a list this workspace does not have. */
export function listIsMissing(want: { module: string; instance: string | null }, live: LiveTable[]): boolean {
  if (live === TABLES_UNREAD || !want.instance || want.instance === want.module) return false;
  return !live.some((t) => t.instance === want.instance);
}

const isCandidate = (c: unknown): c is OfferLike => !!c && typeof c === "object" && typeof (c as OfferLike).module === "string";
const asOffer = <C extends OfferLike>(c: C, by: OfferedTable): C => ({ ...c, module: by.module, instance: by.instance, kind: by.kind, label: by.label, bundle_external_id: by.bundle_external_id });

/** The candidates as the workspace stands: every one is a list that is here,
 *  or an offer that says it would be made. The same array when nothing moved. */
export function candidatesAsTheyStand<C>(candidates: C[], live: LiveTable[], offers: readonly OfferedTable[] = []): C[] {
  if (live === TABLES_UNREAD) return candidates;
  let changed = false;
  let lost: OfferLike | null = null;
  const next: C[] = [];
  for (const c of candidates) {
    if (!isCandidate(c)) {
      next.push(c);
      continue;
    }
    if (c.bundle_external_id) {
      const r = resolveOffer(c, live);
      changed ||= r !== c;
      next.push(r);
      continue;
    }
    const s = standingOf(c, live, offers);
    if (s.is === "here") {
      next.push(c);
      continue;
    }
    changed = true;
    if (s.is === "moved") next.push(filedAs(c, s.to));
    else {
      lost ??= c;
      if (s.is === "offer") next.push(asOffer(c, s.by));
    }
  }
  if (!changed) return candidates;
  const seen = new Set<string>();
  const out = next.filter((c) => {
    if (!isCandidate(c)) return true;
    const k = key(c.module, c.instance);
    return seen.has(k) ? false : !!seen.add(k);
  });
  if (!lost) return out;
  // Somewhere that is here leads: making a list is a choice beside it, never
  // the answer while one that is on can hold the thing (#6099).
  const filing = (c: C) => isCandidate(c) && !c.bundle_external_id;
  const at = out.findIndex(filing);
  if (at > 0) return [out[at]!, ...out.filter((_, i) => i !== at)];
  if (at === 0) return out;
  const own = live.find((t) => t.instance === null && t.module === lost!.module) ?? live.find((t) => t.instance === null && !!t.kind);
  if (!own) return out;
  const { bundle_external_id: _o, notes: _n, category: _c, place_fields: _p, ...rest } = lost as OfferLike & Record<string, unknown>;
  return [filedAs({ ...rest, fields: {}, basis: "fallback" } as unknown as OfferLike, own) as unknown as C, ...out];
}

const listOf = (raw: unknown): unknown[] | null => (Array.isArray(raw) ? raw : null);
const waiting = (row: object) => {
  const s = (row as { status?: unknown }).status;
  return s === undefined || s === null || s === "pending";
};

/** Whether judging these rows needs the lists apps would make: only when one
 *  names a list that is not here, so the common read asks for nothing. */
export function needsOffers(rows: ReadonlyArray<{ suggested_candidates?: unknown; suggested_metadata?: unknown }>, live: LiveTable[]): boolean {
  if (live === TABLES_UNREAD) return false;
  return rows.some((row) => {
    if (!waiting(row)) return false;
    const picked = storedDestinationOf(row.suggested_metadata);
    if (picked?.by === "person" && standingOf(picked, live, []).is === "gone") return true;
    return (listOf(row.suggested_candidates) ?? []).some((c) => isCandidate(c) && !c.bundle_external_id && standingOf(c, live, []).is === "gone");
  });
}

/** A row's candidates and the person's own pick, resolved. The row comes back
 *  unchanged (the same object) when everything on it still stands. A filed or
 *  deleted row is history and is shown as it was. */
export function withResolvedOffers<R extends { suggested_candidates?: unknown; suggested_metadata?: unknown }>(row: R, live: LiveTable[], offers: readonly OfferedTable[] = []): R {
  if (live === TABLES_UNREAD) return row;
  const cands = listOf(row.suggested_candidates);
  if (!waiting(row)) {
    if (!cands || !live.length) return row;
    const was = cands.map((c) => (isCandidate(c) && c.bundle_external_id ? resolveOffer(c, live) : c));
    return was.some((c, i) => c !== cands[i]) ? { ...row, suggested_candidates: was } : row;
  }
  let next = cands ? candidatesAsTheyStand(cands, live, offers) : cands;
  let meta = row.suggested_metadata;
  const picked = storedDestinationOf(meta);
  const offered = picked && (cands ?? []).some((c) => isCandidate(c) && !!c.bundle_external_id && c.module === picked.module && (c.instance ?? null) === picked.instance);
  if (picked?.by === "person") {
    const s = standingOf(picked, live, offers);
    if (s.is === "moved") meta = withPick(meta, { ...picked, module: s.to.module, instance: s.to.instance, label: s.to.label, kind: s.to.kind ?? (s.to.instance ? `${s.to.instance}:item` : picked.kind) });
    else if (s.is === "offer") {
      // Their pick stands, said as what it is: the app that makes it rides on
      // the candidate every reader takes the offer from.
      const list = next ?? [];
      if (!list.some((c) => isCandidate(c) && c.module === s.by.module && (c.instance ?? null) === s.by.instance)) next = [...list, asOffer({ module: s.by.module, instance: s.by.instance, label: s.by.label, fields: {} } as OfferLike, s.by)];
      if (picked.module !== s.by.module) meta = withPick(meta, { ...picked, module: s.by.module, kind: s.by.kind });
    } else if (s.is === "gone" && !offered) meta = withPick(meta, null);
  }
  if (next === cands && meta === row.suggested_metadata) return row;
  return { ...row, ...(next === cands ? {} : { suggested_candidates: next }), ...(meta === row.suggested_metadata ? {} : { suggested_metadata: meta }) };
}

function withPick(meta: unknown, pick: object | null): Record<string, unknown> {
  const { [DESTINATION_KEY]: _was, ...rest } = (meta ?? {}) as Record<string, unknown>;
  return pick ? { ...rest, [DESTINATION_KEY]: pick } : rest;
}

/** The workspace's tables now, through the platform seam. TABLES_UNREAD on
 *  failure: a reader that cannot see the workspace shows what the row says. */
export async function liveTablesOf(orgId: string): Promise<LiveTable[]> {
  try {
    const instances = await platform().instances.list(orgId);
    const own = new Map(scanTargetsRegistered().map((s) => [s.kind.split(":")[0]!, s.kind]));
    return instances.map((i) => {
      const kind = i.is_default ? own.get(i.module_name) : `${i.instance_name}:item`;
      return { module: i.module_name, instance: i.is_default ? null : i.instance_name, label: i.display_name, ...(kind ? { kind } : {}) };
    });
  } catch (err) {
    console.warn("[core-scan] could not read the workspace's tables to resolve offers:", (err as Error).message);
    return TABLES_UNREAD;
  }
}
