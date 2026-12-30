import { sql } from "kysely";
import { platform } from "@cobblr/platform-contract";
import { discordMessageCall, DiscordMessageError, type DiscordMessage } from "@cobblr/platform-net/discord-messages";
import { meta } from "../db/meta.js";
import { registerWorker, QueueRetryAfter } from "./queue.js";
import { settleForDisplay, notificationStateKinds } from "./notification-subjects.js";
import { settledMessage, settledButtons, settledRow, originalOf, isComponentsV2Message } from "./discord-interaction.js";
import { customIdFor } from "./channels/discord-card.js";
import { notifyFetch } from "./channels/http-helpers.js";

const QUEUE = "platform.discord-card-close";
interface Copy {
  id: string;
  org_id: string;
  notification_id: string;
  channel_id: string;
  message_id: string;
  subscription_id: string | null;
  webhook: boolean;
  webhook_id: string | null;
  edit: Record<string, unknown> | null;
  answered_ids: string[];
}
export async function rememberDiscordCopy(notificationId: string, message: { id: string; channel_id: string }, subscriptionId?: string, webhookId?: string): Promise<void> {
  await sql`insert into notification_discord_copies(org_id, notification_id, channel_id, message_id, subscription_id, webhook, webhook_id)
    select org_id, id, ${message.channel_id}, ${message.id}, ${subscriptionId ?? null}::uuid, ${!!subscriptionId}, ${webhookId ?? null}
      from notifications where id = ${notificationId}::uuid
    on conflict(channel_id, message_id) do nothing`.execute(meta);
}

export function closedDiscordCopy(message: DiscordMessage, notificationId: string, removed: string[], outcome: string, all: boolean): Record<string, unknown> {
  if (isComponentsV2Message(message)) {
    let components = message.components;
    for (const id of removed) {
      if (JSON.stringify(components).includes(customIdFor(notificationId, id))) components = settledRow(components, customIdFor(notificationId, id), outcome).data.components;
    }
    return { components, flags: 1 << 15 };
  }
  return all ? settledMessage(originalOf(message as Parameters<typeof originalOf>[0]), outcome).data
    : settledButtons(message, removed.map((id) => customIdFor(notificationId, id)), outcome).data;
}

function statefulCopies() {
  const kinds = notificationStateKinds();
  return sql<boolean>`(n.id is null or n.entity_type = any(${kinds.entities}::text[])
    or exists(select 1 from jsonb_array_elements(coalesce(n.actions, '[]'::jsonb)) a
      where a->>'action' = any(${kinds.actions}::text[])))`;
}

export async function discoverClosedDiscordCopies(orgId: string): Promise<void> {
  const copies = (await sql<Copy>`select c.* from notification_discord_copies c
    left join notifications n on n.id = c.notification_id
    where c.org_id = ${orgId}::uuid and c.closed_at is null and c.job_id is null
      and ${statefulCopies()} order by c.checked_at, c.id limit 100`.execute(meta)).rows;
  for (const copy of copies) {
    await sql`update notification_discord_copies set checked_at = now() where id = ${copy.id}::uuid`.execute(meta);
    const row = await meta.selectFrom("notifications").selectAll().where("id", "=", copy.notification_id).executeTakeFirst();
    const display = row ? (await settleForDisplay([row]))[0]! : null;
    const open = new Set(display?.actions?.map((a) => a.id) ?? []);
    const removed = (row?.actions ?? []).filter((a) => !open.has(a.id) && !copy.answered_ids.includes(a.id)).map((a) => a.id);
    if (row && !removed.length) continue;
    const labels = Object.fromEntries(removed.map((id) => [id, display?.card?.rows?.find((_r, i) => row?.card?.rows?.[i]?.actions?.includes(id))?.settled?.label ?? display?.settled?.label ?? "Answered."]));
    const outcome = display?.settled?.label ?? display?.card?.rows?.find((r) => r.settled)?.settled?.label ?? "No longer available.";
    // One statement: a restart cannot leave a marked copy without its durable job.
    await sql`with claimed as (
      select id from notification_discord_copies where id = ${copy.id}::uuid and job_id is null and closed_at is null for update
    ), job as (
      insert into core_queue_jobs(org_id, queue, payload, max_attempts)
      select ${orgId}::uuid, ${QUEUE}, ${JSON.stringify({ copyId: copy.id, removed, labels, outcome, all: !display?.actions?.length })}::jsonb, 8 from claimed
      returning id
    )
    update notification_discord_copies set job_id = job.id from job where notification_discord_copies.id = ${copy.id}::uuid`.execute(meta);
  }
}

async function webhookCall(copy: Copy, method: "GET" | "PATCH", body?: unknown): Promise<DiscordMessage | null> {
  if (!copy.subscription_id) return null;
  const sub = await meta.selectFrom("notification_subscriptions").select("config").where("id", "=", copy.subscription_id).where("org_id", "=", copy.org_id).executeTakeFirst();
  const url = (sub?.config as { webhook_url?: string } | null)?.webhook_url;
  if (!url) return null;
  const endpoint = new URL(url);
  if (endpoint.origin !== "https://discord.com" || !/^\/api\/webhooks\/\d+\/[\w-]+\/?$/.test(endpoint.pathname)) return null;
  if (endpoint.pathname.split("/")[3] !== copy.webhook_id) return null;
  endpoint.pathname = `${endpoint.pathname.replace(/\/+$/, "")}/messages/${copy.message_id}`;
  endpoint.searchParams.delete("wait");
  const res = await notifyFetch(copy.org_id, endpoint.href, {
    method, headers: { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(8000),
  });
  if ([403, 404, 401].includes(res.status)) return null;
  if (!res.ok) {
    const data = await res.json().catch(() => ({})) as { retry_after?: number };
    const after = Number(res.headers.get("retry-after") ?? data.retry_after ?? 1);
    throw new DiscordMessageError(res.status, Number.isFinite(after) ? Math.max(1, after) : 1);
  }
  return await res.json() as DiscordMessage;
}

export async function editClosedDiscordCopy(payload: Record<string, unknown>): Promise<void> {
  const copy = (await sql<Copy>`select * from notification_discord_copies where id = ${String(payload.copyId)}::uuid and closed_at is null`.execute(meta)).rows[0];
  if (!copy) return;
  const call = (method: "GET" | "PATCH", body?: unknown) => copy.webhook ? webhookCall(copy, method, body)
    : discordMessageCall(`/channels/${copy.channel_id}/messages/${copy.message_id}`, method, body);
  try {
    if (!copy.edit) {
      const message = await call("GET");
      if (message) {
        const componentText = JSON.stringify(message.components ?? []);
        const removed = payload.all === true
          ? [...componentText.matchAll(/"custom_id":"cbl:([0-9a-f-]+):([A-Za-z0-9_-]+)"/g)].filter((m) => m[1] === copy.notification_id).map((m) => m[2]!)
          : (payload.removed as string[]).filter((id) => copy.webhook || componentText.includes(customIdFor(copy.notification_id, id)));
        if (!copy.webhook && !JSON.stringify(message.components ?? []).includes("cbl:")) {
          await sql`update notification_discord_copies set closed_at = now() where id = ${copy.id}::uuid`.execute(meta);
          return;
        }
        const labels = payload.labels as Record<string, string> | undefined;
        const groups = new Map<string, string[]>();
        for (const id of removed) {
          const label = labels?.[id] ?? String(payload.outcome);
          groups.set(label, [...(groups.get(label) ?? []), id]);
        }
        let current = message;
        if (payload.all === true && !isComponentsV2Message(message)) {
          copy.edit = closedDiscordCopy(message, copy.notification_id, removed, [...new Set(groups.keys())].join(" · ") || String(payload.outcome), true);
        } else {
          for (const [label, ids] of groups) current = { ...current, ...closedDiscordCopy(current, copy.notification_id, ids, label, false) };
          copy.edit = { content: current.content, components: current.components, ...(isComponentsV2Message(current) ? { flags: 1 << 15 } : {}) };
        }
        copy.edit.allowed_mentions = { parse: [] };
        // jsonb-object-ok: the exact replacement, kept before PATCH so a retry never appends the outcome twice.
        await sql`update notification_discord_copies set edit = ${JSON.stringify(copy.edit)}::jsonb where id = ${copy.id}::uuid`.execute(meta);
      }
    }
    if (copy.edit) await call("PATCH", copy.edit);
    if (payload.all === true) {
      await sql`update notification_discord_copies set closed_at = now() where id = ${copy.id}::uuid`.execute(meta);
    } else {
      await sql`update notification_discord_copies
        set answered_ids = answered_ids || ${payload.removed as string[]}::text[], job_id = null, edit = null
        where id = ${copy.id}::uuid`.execute(meta);
    }
  } catch (err) {
    if (err instanceof DiscordMessageError && [401, 403, 404].includes(err.status)) {
      await sql`update notification_discord_copies set closed_at = now() where id = ${copy.id}::uuid`.execute(meta);
      return;
    }
    if (err instanceof DiscordMessageError && err.status === 429) throw new QueueRetryAfter(err.retryAfterSec);
    throw err;
  }
}

export function registerDiscordCardCopies(): void {
  registerWorker(QUEUE, async ({ payload }) => editClosedDiscordCopy(payload));
  // SAYS-WHY: the answer is recorded where it was given; this pass only copies that answer onto the other Discord messages.
  // BORN WITH: rememberDiscordCopy records each delivery; the same scan handles new and existing workspaces.
  platform().sweeps.register({
    name: "platform.discord-card-copies", everyMs: 30_000, firstAfterMs: 5_000,
    candidates: async (orgIds) => {
      if (!orgIds.length) return [];
      const rows = await sql<{ org_id: string }>`select distinct c.org_id from notification_discord_copies c
        left join notifications n on n.id = c.notification_id
        where c.org_id = any(${orgIds}::uuid[]) and c.closed_at is null and c.job_id is null
          and ${statefulCopies()}`.execute(meta);
      return rows.rows.map((r) => r.org_id);
    },
    visit: async ({ orgId }) => discoverClosedDiscordCopies(orgId),
  });
}
