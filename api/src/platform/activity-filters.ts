// The filters of GET /:slug/activity (#10067). One it cannot use is skipped and
// named in the answer, so a saved link or a script goes on working; it is
// refused only when skipping it would answer with the whole workspace.
import type { AuthMethod } from "../db/schema.js";
import { meta } from "../db/meta.js";
import { baseKindOf } from "./entities.js";
import type { ListParams } from "./activity.js";
import { commaList, kindFilter, positiveInt, slugFilter, UnusableFilter } from "./list-filters.js";

const KNOWN = ["limit", "before", "actions", "auth_methods", "api_token_id", "kind", "entity_type", "module", "entity_kind", "entity_id", "reasons"] as const;

export interface ActivityFilters {
  list: Omit<ListParams, "orgId" | "fromId" | "cursorBeforeId">;
  before?: number;
  /** The record kind as the caller named it ("vehicles:item"), for wording. */
  entityKind: string | null;
  /** Filters given and not used, by name. */
  ignored: string[];
}

/** A name that reads as meant to narrow the list: "record_id", "entitytype". */
const NARROWS = /id$|^entity|^record|^item|kind|type|module|action|user|actor/i;

/** The kind a record's lines are logged under, when only its id was given.
 *  Null when nothing, or more than one kind, was logged under it. */
async function loggedAs(orgId: string, id: string): Promise<{ module: string; type: string } | null> {
  const found = await meta.selectFrom("activity_log").select(["module_name", "entity_type"]).distinct()
    .where("org_id", "=", orgId).where("entity_id", "=", id).limit(2).execute();
  return found.length === 1 && found[0]!.module_name ? { module: found[0]!.module_name, type: found[0]!.entity_type } : null;
}

export async function activityFilters(orgId: string, query: Record<string, unknown>): Promise<ActivityFilters> {
  const ignored: string[] = [];
  /** Skipped filters that were meant to narrow the list. */
  const lost: string[] = [];
  const skip = (name: string, why: string, narrowing = false) => {
    ignored.push(name);
    if (narrowing) lost.push(why);
  };
  const q: Partial<Record<(typeof KNOWN)[number], string>> = {};
  for (const [name, value] of Object.entries(query)) {
    const known = (KNOWN as readonly string[]).includes(name);
    const paging = name === "limit" || name === "before";
    if (!known) skip(name, `This list has no filter called "${name}". It takes: ${KNOWN.join(", ")}.`, NARROWS.test(name));
    else if (typeof value !== "string" || !value.trim()) skip(name, `The filter "${name}" needs one value.`, !paging);
    else q[name as (typeof KNOWN)[number]] = value.trim();
  }
  const read = <T>(name: (typeof KNOWN)[number], parse: () => T, narrowing = true): T | undefined => {
    try {
      return parse();
    } catch (err) {
      if (!(err instanceof UnusableFilter)) throw err;
      skip(name, err.message, narrowing);
      return undefined;
    }
  };

  const limit = Math.min(read("limit", () => positiveInt("limit", q.limit), false) ?? 25, 100);
  const before = read("before", () => positiveInt("before", q.before), false);
  const actions = read("actions", () => commaList("actions", q.actions));
  const authMethods = read("auth_methods", () => commaList<AuthMethod>("auth_methods", q.auth_methods, ["session", "api_token", "system"]));
  // `kind` is how an app names a kind ("digifab:job", or a bare "job").
  const kind = read("kind", () => kindFilter(q.kind));
  let entityType = q.entity_type ?? kind?.type;
  let moduleName = read("module", () => slugFilter("module", q.module ?? kind?.module));
  const list: ActivityFilters["list"] = { limit, actions, authMethods, apiTokenId: q.api_token_id };
  let entityKind: string | null = null;

  // One record's history (the History panel on every record): its kind is
  // resolved to the module kind it is logged under, so a collection's item
  // ("vehicles:item") reads the same log as the module's own kind.
  if (q.entity_kind) {
    const [module, type] = (await baseKindOf(orgId, q.entity_kind)).split(":");
    if (!module || !type) skip("entity_kind", `There is no record kind "${q.entity_kind}" here.`, true);
    else {
      entityKind = q.entity_kind;
      // entity_kind names the record; a kind filter that says otherwise is skipped.
      if ((entityType && entityType !== type) || (moduleName && moduleName !== module)) skip(q.kind ? "kind" : q.module ? "module" : "entity_type", "");
      [moduleName, entityType] = [module, type];
      if (q.entity_id) list.entity = { module, type, id: q.entity_id };
    }
  }
  if (q.entity_id && !list.entity) {
    // The id alone answers for that record. With a type, it is also how one
    // thing the kernel logs with no module is asked (a wire's firings, #6129).
    const as = entityType ? null : await loggedAs(orgId, q.entity_id);
    if (as && (!moduleName || moduleName === as.module)) list.entity = { ...as, id: q.entity_id };
    else list.entityId = q.entity_id;
  }
  if (q.reasons === "1") list.reasons = true;
  if (entityType) list.entityType = entityType;
  if (moduleName) list.moduleName = moduleName;

  const narrowed = list.entity || list.entityId || list.entityType || list.moduleName || actions || authMethods || list.apiTokenId;
  if (lost.length && !narrowed) throw new UnusableFilter(lost[0]!);
  return { list, ...(before ? { before } : {}), entityKind, ignored };
}
