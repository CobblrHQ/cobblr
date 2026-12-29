// Activity lines as one reader may see them: named, linked and said in words,
// with what is hidden from them left out. GET /:slug/activity and the "what
// happened here" story both read through this, so they cannot differ (#10067).
import { activityPresentation } from "@cobblr/platform-contract/activity-summary";
import { roleSatisfies } from "@cobblr/platform-contract/org-roles";
import type { Because } from "@cobblr/platform-contract/story";
import { meta } from "../db/meta.js";
import type { OrgRole } from "../db/schema.js";
import { accountEmailFor, diffWithoutEmails, seesAccountEmails, withoutOtherEmails } from "./account-emails.js";
import type { ActivityEntry } from "./activity.js";
import { nameActivityRows } from "./activity-subjects.js";
import { describeChanges } from "./history-describe.js";
import { getHistoryWriterFor } from "./history-store.js";
import { hiddenForRows } from "./readable-history.js";
import { historyBag, publicHistoryDiff } from "./record-history.js";

export interface FeedReader {
  org: Parameters<typeof nameActivityRows>[0];
  db: Parameters<typeof nameActivityRows>[1];
  userId: string;
  role: OrgRole;
}

export const WITHHELD = "Something changed here that you may not see.";

/** A line's reason as its reader may see it. Words that speak of a field
 *  hidden from them are not shown at all: they may hold its value. */
function readableReason(i: ActivityEntry, diff: unknown, hidden: ReadonlySet<string>): { because: Because | null; diff: unknown } {
  const because = (i.because ?? null) as Because | null;
  if (!because) return { because: null, diff };
  const fieldsIn = (value: unknown): string[] => {
    if (!value || typeof value !== "object") return [];
    if (Array.isArray(value)) return value.flatMap(fieldsIn);
    const object = value as Record<string, unknown>;
    return [...Object.keys(object), ...(typeof object.field === "string" ? [object.field] : []), ...Object.values(object).flatMap(fieldsIn)];
  };
  const spoken = [...(because.about ?? []), ...fieldsIn(because.saw?.before), ...fieldsIn(because.saw?.after)];
  if (spoken.some((f) => hidden.has(f))) return { because: null, diff: { said: WITHHELD } };
  return { because, diff };
}

// history-raw: each row's diff and reason pass through readableHistory and readableReason below.
export async function presentLines(reader: FeedReader, items: ActivityEntry[], entityKind: string | null) {
    // Name the actor and token according to the reader's permissions.
    const tokenIds = [...new Set(items.map((i) => i.api_token_id).filter((x): x is string => !!x))];
    const userIds = [...new Set(items.map((i) => i.user_id).filter((x): x is string => !!x))];
    const tokenRows = tokenIds.length
      ? await meta
          .selectFrom("api_tokens")
          .select(["id", "name", "token_prefix", "user_id"])
          .where("id", "in", tokenIds)
          .execute()
      : [];
    const userRows = userIds.length
      ? await meta
          .selectFrom("users")
          .select(["id", "display_name", "email"])
          .where("id", "in", userIds)
          .execute()
      : [];
    const tokenById = new Map(tokenRows.map((t) => [t.id, t]));
    // A personal API token is its owner's: its name and prefix are shown to
    // them and to an owner or admin. Everyone else reads "an API token".
    const seesTokens = roleSatisfies(reader.role, ["owner", "admin"]);
    const tokenFor = (id: string) => {
      const t = tokenById.get(id);
      if (t && !seesTokens && t.user_id !== reader.userId) return { id, name: "an API token", prefix: null };
      return { id, name: t?.name ?? "(revoked)", prefix: t?.token_prefix ?? null };
    };
    const userById = new Map(userRows.map((u) => [u.id, u]));

    // Each row's subject named and linked, by the one namer every door the
    // log is read through shares (activity-subjects.ts, #5906).
    const names = await nameActivityRows(reader.org, reader.db, { userId: reader.userId, role: reader.role }, items);
    const kindOf = (i: { id: number; module_name: string | null; entity_type: string }): string | undefined => names.get(i.id)?.kind ?? undefined;

    const writersByKind = new Map<string, ReturnType<typeof getHistoryWriterFor>>();
    for (const i of items) {
      const kind = kindOf(i) ?? (i.module_name ? `${i.module_name}:${i.entity_type}` : i.entity_type);
      if (roleSatisfies(reader.role, ["owner", "admin"]) && Object.keys(historyBag(historyBag(i.diff).version_before)).length && !writersByKind.has(kind)) writersByKind.set(kind, getHistoryWriterFor(reader.org.id, kind));
    }
    // Each line as this reader may read it (readable-history.ts): no field hidden from them, never the earlier row.
    const hidden = await hiddenForRows(reader.org.id, { userId: reader.userId, role: reader.role },
      items.map((i) => ({ module_name: i.module_name, entity_type: i.entity_type, kind: kindOf(i), diff: i.diff })));
    const readable = items.map((i, n) => publicHistoryDiff(seesAccountEmails(reader.role) || !/^invite_/.test(i.action) ? i.diff : diffWithoutEmails(i.diff), hidden[n]!));
    const shown = await Promise.all(items.map(async (i, n) => {
      const kind = kindOf(i) ?? (i.module_name ? `${i.module_name}:${i.entity_type}` : i.entity_type);
      return { ...i, ...readableReason(i, readable[n], hidden[n]!), restorable: !!Object.keys(historyBag(historyBag(i.diff).version_before)).length && !!await writersByKind.get(kind) };
    }));

    // What each edit changed, in words: labels, values by type, a photo as a
    // photo, never a column name, an id or a path (history-describe.ts).
    const said = await describeChanges(
      reader.org.id,
      reader.org.slug,
      shown.map((i) => {
        const base = i.module_name ? `${i.module_name}:${i.entity_type}` : i.entity_type;
        const coll = kindOf(i) ?? (entityKind || null);
        return { action: i.action, diff: i.diff, kinds: coll && coll !== base ? [coll, base] : [base] };
      }),
      { userId: reader.userId },
    ).catch((err) => {
      console.error("[activity] describing changes failed:", (err as Error).message);
      return items.map(() => []);
    });
    return shown.map((i, n) => {
        const entry = {
        ...i,
        said: said[n] ?? [],
        // Rows about the workspace itself have no record to resolve: a module
        // is said by its name ("turned on Lists"), an account joining by the
        // workspace it joined, never by the internal type ("org module").
        entity_title: names.get(i.id)?.title ?? null,
        entity_kind: names.get(i.id)?.kind ?? null,
        actor: i.user_id
          ? {
              id: i.user_id,
              display_name: userById.get(i.user_id)?.display_name ?? null,
              email: accountEmailFor({ id: reader.userId, role: reader.role }, i.user_id, userById.get(i.user_id)?.email ?? null),
            }
          : null,
        token: i.api_token_id ? tokenFor(i.api_token_id) : null,
        };
        const presentation = activityPresentation({ ...entry, diff: { ...historyBag(entry.diff), ...names.get(i.id)?.contextDiff } }, reader.org.slug, reader.userId, names.get(i.id)?.subject);
        return { ...entry, ...presentation, hidden: presentation.hidden || (entry.because as Because | null)?.leftAlone === true };
      });
}

/** A row's words, diff and subject come from many places that may name an
 *  account; whoever may not read other accounts' addresses reads none of
 *  them (#8659). */
export async function withoutOthersAddresses<T>(reader: { org: { id: string }; userId: string; role: OrgRole }, answer: T): Promise<T> {
  if (seesAccountEmails(reader.role)) return answer;
  const accounts = await meta.selectFrom("org_memberships as m").innerJoin("users as u", "u.id", "m.user_id").select(["u.id", "u.email"]).where("m.org_id", "=", reader.org.id).execute();
  const invited = await meta.selectFrom("workspace_invites").select("invited_email").where("org_id", "=", reader.org.id).where("invited_email", "is not", null).execute();
  return withoutOtherEmails(answer, [...accounts.filter((a) => a.id !== reader.userId).map((a) => a.email), ...invited.map((i) => i.invited_email!)]) as T;
}
