import { sql, type Kysely } from "kysely";
import { numberReport, registeredNumberChecks, type NumberCheck, type NumberDifference, type NumberCheckResult, type NumberReport } from "@cobblr/platform-contract/number-checks";

export async function runNumberChecks(db: Kysely<unknown>, orgId: string, enabled: ReadonlySet<string>, checks = registeredNumberChecks(), timeoutMs = 5000, platformDb: Kysely<unknown> = db): Promise<NumberReport> {
  const results: NumberCheckResult[] = [];
  for (const check of checks.filter(c => !c.module || enabled.has(c.module)).sort((a, b) => Number(!!a.runLast) - Number(!!b.runLast))) {
    const limitMs = check.timeoutMs ?? timeoutMs;
    let progress: { note: string; count: number; examples: NumberDifference[] } | undefined;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const base = { id: check.id, name: check.name, compares: check.compares, limits: check.limits };
    try {
      if (check.requires?.some(dependency => !enabled.has(dependency))) {
        results.push({ ...base, status: "not_compared", count: null, examples: [], notCompared: { count: null, reason: check.dependencyNote ?? "Something this needs is switched off, so there is nothing to compare." } });
        continue;
      }
      const out = await Promise.race([
        (check.database === "platform" ? platformDb : db).transaction().setIsolationLevel("repeatable read").execute(async trx => {
          controller.signal.throwIfAborted();
          await sql`set transaction read only`.execute(trx);
          await sql`select set_config('statement_timeout', ${String(limitMs)}, true)`.execute(trx);
          await sql`select set_config('idle_in_transaction_session_timeout', ${String(limitMs)}, true)`.execute(trx);
          return check.run({ db: trx, orgId, signal: controller.signal, progress: (note, count, examples) => { progress = { note, count, examples: [...examples] }; } });
        }),
        new Promise<never>((_, reject) => { timer = setTimeout(() => { controller.abort(); reject(new Error("Check timed out")); }, limitMs); }),
      ]);
      results.push({ ...base, status: out.count ? "differs" : "agrees", count: out.count, examples: out.examples, ...(out.notCompared ? { notCompared: out.notCompared } : {}) });
    } catch (error) {
      const code = (error as { code?: string }).code;
      const behind = ["42P01", "42703", "42883"].includes(code || "");
      results.push({ ...base, status: "unfinished", count: progress?.count ?? null, examples: progress?.examples ?? [], note: behind ? "Workspace module updates are unfinished. Try again after the workspace has finished updating." : progress ? `${progress.note} This check could not finish; try again when the workspace is quieter.` : controller.signal.aborted ? "This check reached its time limit. Try again when the workspace is quieter." : "This check failed. Try again or ask support." });
    } finally {
      controller.abort();
      clearTimeout(timer);
    }
  }
  return numberReport(results);
}

export const automationNumberCheck: NumberCheck = {
  id: "platform.automations", database: "platform", name: "Automations and their results",
  compares: "Automations that failed, or are more than an hour late.",
  limits: "A failed one is listed until it is retried successfully or dismissed in Wires.",
  run: async context => {
    const { readNumberPages } = await import("@cobblr/platform-contract/number-checks");
    return readNumberPages(context, sql<NumberDifference>`select ('job-' || id::text) as id, 'Waiting or failed job' as label, '/wires' as href
      from core_queue_jobs where org_id = ${context.orgId}
      and (status = 'failed' or (status in ('queued','running') and run_at < now() - interval '1 hour'))
      union all select ('delivery-' || id::text), 'Automation needs a retry or a dismissal', '/wires'
      from wire_event_receipts where org_id = ${context.orgId} and (status = 'may_have_run'
        or (status = 'failed' and coalesce(next_attempt_at, case when jsonb_exists(chain, 'producerQueue') then updated_at else '-infinity' end) < now() - interval '1 hour')
        or (status = 'pending' and updated_at < now() - interval '1 hour'))
      union all select ('failure-' || l.id::text), 'Automation reported a failure', '/wires'
      from activity_log l where l.org_id = ${context.orgId} and l.action = 'wire_failed' and l.occurred_at > now() - interval '1 day'
        and not exists (select 1 from wire_event_receipts r where r.org_id = l.org_id and r.event_name = l.diff->>'event'
          and r.created_at <= l.occurred_at and r.updated_at >= l.occurred_at
          and exists (select 1 from jsonb_array_elements(r.bindings) b where b->>'id' = l.entity_id))`);
  },
};
