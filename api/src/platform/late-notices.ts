import { countOf } from "@cobblr/platform-contract";
import { randomUUID } from "node:crypto";
import { sql } from "kysely";
import { meta } from "../db/meta.js";
import { registerWorker } from "./queue.js";
import { dispatch, notifyAccount, type DispatchParams, type NotifyAccountParams } from "./notifications.js";
import { currentBecause, currentChainId, runBecause, runChain } from "../lib/request-context.js";
import { hiddenFrom } from "./record-access.js";
import type { NoticeOrigin } from "./notice-claims.js";

/** The records a held notice is about: what its reader must be allowed to open when it goes. */
function recordsOf(item: Pending): string[] {
  if (item.mode !== "workspace") return [];
  return [...new Set([...(item.notice.entityId ? [item.notice.entityId] : []), ...(item.notice.subjects ?? []).map((subject) => subject.id)])];
}

const QUEUE = "platform.late-notices";
const WINDOW_MS = 30_000;
type Pending = ({ mode: "workspace"; notice: DispatchParams } | { mode: "account"; notice: NotifyAccountParams }) & { origin?: NoticeOrigin };

export function lateSummary(lines: string[]): { message: string; card: { heading: string; body: string } } {
  const heading = countOf(lines.length, "update") + " found late";
  return { message: `${heading}: ${lines.join("; ")}`, card: { heading, body: lines.join("\n") } };
}

export async function holdLateNotice(mode: Pending["mode"], notice: DispatchParams | NotifyAccountParams, fresh = false): Promise<string> {
  const workspace = "orgId" in notice;
  const orgId = workspace ? notice.orgId : notice.representativeOrgId;
  const event = workspace ? notice.eventType : notice.notificationType;
  // Never append to a claimed job: a delayed insert may arrive after its worker read it.
  const bucket = Math.floor(Date.now() / WINDOW_MS);
  const delivery = workspace ? null : {
    origin: notice.originChannel, only: notice.only,
    email: notice.email ? { from: notice.email.from, replyTo: notice.email.replyTo, inReplyTo: notice.email.inReplyTo, references: notice.email.references, discordInvite: notice.email.discordInvite } : null,
  };
  const separate = fresh || (workspace && !!notice.actions?.length);
  const key = JSON.stringify([mode, notice.userId, event, delivery, bucket, ...(separate ? [randomUUID()] : [])]);
  const reason = currentBecause();
  const origin: NoticeOrigin = { chainId: currentChainId(), because: reason ? { rule: reason.rule } : null,
    ...("entityId" in notice && notice.module && notice.entityType && notice.entityId
      ? { ref: { module: notice.module, entityType: notice.entityType, entityId: notice.entityId } } : {}) };
  const item = { mode, notice, origin };
  const row = await meta.insertInto("core_queue_jobs").values({
    org_id: orgId, queue: QUEUE, idempotency_key: key,
    run_at: new Date((bucket + 1) * WINDOW_MS + 5_000),
    // jsonb-object-ok: one queue envelope, appended atomically below.
    payload: { items: [item] },
  }).onConflict((oc) => oc.columns(["org_id", "queue", "idempotency_key"])
    .where(sql<boolean>`idempotency_key is not null and status in ('queued', 'running')`)
    .doUpdateSet({ payload: sql`jsonb_set(core_queue_jobs.payload, '{items}', core_queue_jobs.payload->'items' || ${JSON.stringify([item])}::jsonb)` }).where("core_queue_jobs.status", "=", "queued"))
    .returning("id").executeTakeFirst();
  return row?.id ?? holdLateNotice(mode, notice, true);
}

export function registerLateNotices(): void {
  registerWorker(QUEUE, async (job) => {
    const seen = new Set<string>();
    const held = (job.payload.items as Pending[]).filter((item) => {
      const key = item.notice.idempotencyKey;
      if (!key) return true;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    // Access can change while they wait. One record gone from this reader's sight leaves the rest of the news standing.
    const hidden = held[0]?.mode === "workspace" ? await hiddenFrom(job.orgId!, held[0].notice.userId, held.flatMap(recordsOf)) : new Set<string>();
    const items = held.filter((item) => !recordsOf(item).some((id) => hidden.has(id)));
    if (!items.length) return;
    const first = items[0]!;
    const idempotencyKey = `late:${job.id}`;
    // One alone is sent as it was made: its own record behind it, its own picture and buttons.
    if (items.length === 1) {
      const send = async () => {
        const origins = first.origin ? [first.origin] : undefined;
        if (first.mode === "workspace") await dispatch({ ...first.notice, origins, observation: undefined, idempotencyKey: first.notice.idempotencyKey ?? idempotencyKey });
        else await notifyAccount({ ...first.notice, origins, observation: undefined, idempotencyKey: first.notice.idempotencyKey ?? idempotencyKey });
      };
      await runChain(() => first.origin?.because ? runBecause(first.origin.because, send, job.orgId) : send(), first.origin?.chainId ?? undefined);
      return;
    }
    const summary = { ...lateSummary(items.map((i) => i.notice.message)), lateParts: items.map((i) => ({ key: i.notice.idempotencyKey, message: i.notice.message, link_url: i.notice.link_url, origin: i.origin, about: recordsOf(i) })) };
    // Several about one thing still open it; otherwise the bell lists what they were.
    const links = new Set(items.map((i) => i.notice.link_url ?? null));
    const link_url = links.size === 1 ? [...links][0] ?? "/me/notifications" : "/me/notifications";
    if (first.mode === "workspace") {
      const notices = items.filter((item): item is Extract<Pending, { mode: "workspace" }> => item.mode === "workspace");
      const subjects = notices.flatMap((item) => item.notice.subjects ?? []);
      await dispatch({ ...first.notice, ...summary, observation: undefined, idempotencyKey, link_url, no_link_reason: undefined,
        private: notices.some((item) => item.notice.private),
        entityId: undefined, entityType: undefined, picture: undefined, payload: undefined, actions: undefined,
        subjects: subjects.length ? subjects : undefined } as DispatchParams);
    } else {
      await notifyAccount({ ...first.notice, ...summary, observation: undefined, idempotencyKey, link_url, discordMessage: undefined, email: first.notice.email ? { ...first.notice.email, subject: summary.card.heading, text: summary.message, html: undefined } : undefined });
    }
  });
}
