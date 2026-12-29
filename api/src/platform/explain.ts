// The one way an automatic act says why (#10067): a history line carrying
// `because`. Deciding to do nothing is written too, and the same decision
// about the same subject is counted on its line, never written again.
import { randomUUID } from "node:crypto";
import { AsyncResource } from "node:async_hooks";
import { changesOf, type ActivityChange } from "@cobblr/platform-contract/activity-changes";
import { secretHistoryDiff } from "@cobblr/platform-contract/secret-field";
import { isDeepStrictEqual } from "node:util";
import { sql } from "kysely";
import type { Because, ExplainedLine } from "@cobblr/platform-contract/story";
import { runSerialised } from "./exclusive.js";
import { meta } from "../db/meta.js";
import { noteHistoryWrite } from "./history-observations.js";
import { currentBecause, currentChainId, currentVia, runChain, runOutsideRequestScope } from "../lib/request-context.js";

export const EXPLAINED = "explained";

type PrivateAudit = ((line: ExplainedLine) => Promise<void>) | { vault: { folderId: string; fileId: string; name: string } } | { credential: { id: string; userId: string } };
export const EXPLANATION_QUEUE_LIMIT = 256;
export const EXPLANATION_LOCK_WAIT_MS = 100;
const waiting: Array<() => Promise<void>> = [];
let writing: Promise<void> | undefined;
let stopping = false;
let active = false;

/** Resolves on admission, never on persistence. All explanation writers share
 * this bounded queue; a refused line is logged once and discarded. */
export async function explain(p: ExplainedLine, privateAudit?: PrivateAudit): Promise<void> {
  try {
    if (stopping || waiting.length + Number(active) >= EXPLANATION_QUEUE_LIMIT) throw new Error("explanation queue unavailable");
    const at = new Date().toISOString();
    p = JSON.parse(JSON.stringify({ ...p, chainId: p.chainId ?? currentChainId() ?? randomUUID(),
      because: reasonForChange({ action: EXPLAINED, because: p.because }),
    })) as ExplainedLine;
    const saved = p;
    const work = runOutsideRequestScope(() => AsyncResource.bind(async () => {
      await runChain(async () => {
        if (privateAudit || !saved.because.subject) return persistExplanation(saved, privateAudit, at);
        await runSerialised(`explain:${saved.orgId}:${saved.ref.module}:${saved.ref.entityType}:${saved.ref.entityId}:${saved.because.subject}`,
          () => persistExplanation(saved, undefined, at), EXPLANATION_LOCK_WAIT_MS);
      }, saved.chainId ?? undefined);
    }));
    waiting.push(work);
    if (!privateAudit) noteHistoryWrite(saved.ref);
    writing ??= new Promise<void>((resolve) => {
      setImmediate(() => { void writeWaiting().finally(resolve); });
    });
  } catch (err) {
    reportUnwritten(err);
  }
}

function reportUnwritten(err: unknown): void {
  console.error("[explain] line not written:", err instanceof Error ? err.message : "unknown failure");
}

async function writeWaiting(): Promise<void> {
  try {
    while (waiting.length) {
      const work = waiting.shift()!;
      active = true;
      try { await work(); } catch (err) { reportUnwritten(err); }
      finally { active = false; }
    }
  } finally {
    writing = undefined;
  }
}

/** Called after producers stop and before closing the database. Tests can
 * drain without closing admission. The process's forced-exit budget still applies. */
export async function drainExplanations(stop = false): Promise<void> {
  if (stop) stopping = true;
  while (writing) await writing;
}

export function decisionChains(previous: Because | null, originalChain: string | null, originalAt: Date | string, chainId: string | null | undefined, at: string): NonNullable<Because["chains"]> {
  const chains = previous?.chains ?? (originalChain ? [{ id: originalChain, at: new Date(originalAt).toISOString() }] : []);
  return [...chains.filter((chain) => chain.id !== chainId), ...(chainId ? [{ id: chainId, at }] : [])].slice(-20);
}

async function persistExplanation(p: ExplainedLine, privateAudit: PrivateAudit | undefined, at: string): Promise<void> {
  if (typeof privateAudit === "function") return privateAudit({ ...p, chainId: p.chainId ?? currentChainId() });
  if (privateAudit && "credential" in privateAudit) {
    await meta.updateTable("user_credentials")
      .set({ verification: sql<Record<string, unknown>>`coalesce(verification, '{}'::jsonb) || ${JSON.stringify({ because: p.because, chain_id: p.chainId })}::jsonb` })
      .where("id", "=", privateAudit.credential.id).where("user_id", "=", privateAudit.credential.userId).execute();
    return;
  }
  if (privateAudit && "vault" in privateAudit) {
    const privateVault = privateAudit.vault;
    await meta.insertInto("vault_events").values({
      org_id: p.orgId, folder_id: privateVault.folderId, file_id: privateVault.fileId, file_name: privateVault.name,
      user_id: p.userId ?? null, action: EXPLAINED,
      // jsonb-object-ok: the private audit owns this explanation; workspace history never receives it.
      detail: JSON.stringify({ said: p.said, because: p.because, chain_id: p.chainId }) as never,
    }).execute();
    return;
  }
  if (p.because.subject) {
    // history-raw: compares the sentence with the last one, answers nobody.
    const last = await meta
      .selectFrom("activity_log")
      .select(["id", "diff", "because", "chain_id", "occurred_at"])
      .where("org_id", "=", p.orgId)
      .where("module_name", p.ref.module === null ? "is" : "=", p.ref.module)
      .where("entity_type", "=", p.ref.entityType)
      .where("entity_id", "=", p.ref.entityId)
      .where("action", "=", EXPLAINED)
      .where(sql<boolean>`because->>'subject' = ${p.because.subject}`)
      .orderBy("id", "desc")
      .limit(1)
      .executeTakeFirst();
    const decision = (value: unknown) => {
      const { times: _times, lastAt: _lastAt, firstAt: _firstAt, chains: _chains, ...reason } = reasonForChange({ action: EXPLAINED, because: (value ?? {}) as Because }) as Partial<Because>;
      return JSON.parse(JSON.stringify(reason)) as unknown;
    };
    if (last && (last.diff as { said?: unknown } | null)?.said === p.said && isDeepStrictEqual(decision(last.because), decision(p.because))) {
      await meta
        .updateTable("activity_log")
        .set({ chain_id: p.chainId ?? last.chain_id, occurred_at: new Date(at), because: sql`because || jsonb_build_object('times', coalesce((because->>'times')::int, 1) + 1, 'firstAt', coalesce(because->>'firstAt', occurred_at::text), 'lastAt', ${at}::text, 'chains', ${JSON.stringify(decisionChains(last.because as Because | null, last.chain_id, last.occurred_at, p.chainId, at))}::jsonb)` })
        .where("id", "=", last.id)
        .execute();
      return;
    }
    const previous = last?.because as Because | null;
    const policy = (reason: Because | null | undefined) => {
      const { saw: _saw, about: _about, times: _times, firstAt: _first, lastAt: _last, chains: _chains, ...rest } = reasonForChange({ action: EXPLAINED, because: reason ?? { rule: "" } }) ?? {};
      return JSON.parse(JSON.stringify(rest)) as unknown;
    };
    if (last?.chain_id && (previous?.chains?.at(-1)?.id ?? last.chain_id) === p.chainId && (last.diff as { said?: string } | null)?.said === p.said && isDeepStrictEqual(policy(previous), policy(p.because))) {
      const because = { ...previous, ...p.because, chains: decisionChains(previous, last.chain_id, last.occurred_at, p.chainId, at), lastAt: at, about: [...new Set([...(previous?.about ?? []), ...(p.because.about ?? [])])], saw: {
        before: { ...p.because.saw?.before, ...previous?.saw?.before },
        after: { ...previous?.saw?.after, ...p.because.saw?.after },
      } };
      await meta.updateTable("activity_log")
        // jsonb-object-ok: one explanation document, merged within its decision's chain.
        .set({ chain_id: p.chainId ?? last.chain_id, occurred_at: new Date(at), because: JSON.stringify(because) as never }).where("id", "=", last.id).execute();
      return;
    }

  }
  const params = { orgId: p.orgId, userId: p.userId ?? null, action: EXPLAINED, ref: p.ref, diff: { said: p.said },
    because: { ...p.because, chains: decisionChains(null, null, at, p.chainId, at) } };
  const { lineOf, afterLogged } = await import("./activity.js");
  const { insertLine } = await import("./activity-trace.js");
  const { line, write } = await lineOf(params);
  await insertLine({ ...line, occurred_at: at });
  afterLogged(params, write);
}

/** Existing changes keep their existing line; the same explanation seam adds
 * the rule and the record's own observations, never an unrelated event's fields. */
export function reasonForChange(p: { because?: Because; before?: unknown; diff?: unknown; action: string }): Because | undefined {
  const via = currentVia();
  const reason = p.because ?? currentBecause() ?? (via && (via.kind === "automation" || via.kind === "sync") ? { rule: `The ${via.label || via.kind} rule requested this change.` } : undefined);
  if (!reason) return undefined;
  const fields = (value: unknown): Record<string, unknown> | undefined =>
    value && typeof value === "object" && !Array.isArray(value) ? secretHistoryDiff(value) as Record<string, unknown> : undefined;
  const diff = fields(p.diff) ?? {};
  const changes = (Array.isArray(diff.changes) ? diff.changes as ActivityChange[] : changesOf(p.before, diff)).filter((change) => !change.secret);
  const observed = changes.length ? {
    before: Object.fromEntries(changes.map((change) => [change.field, change.from])),
    after: Object.fromEntries(changes.map((change) => [change.field, change.to])),
  } : { before: {}, after: {} };
  return {
    ...reason,
    saw: p.because?.saw ? { before: fields(p.because.saw.before), after: fields(p.because.saw.after) } : observed,
    ledTo: p.because?.ledTo ?? (p.action === EXPLAINED ? [reason.leftAlone ? "This work was left waiting or held back." : "The recorded decision was applied."] : [`Recorded: ${p.action.replace(/_/g, " ")}.`]),
  };
}
