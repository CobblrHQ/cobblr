import { readStockReceipts, type StockReceiptQuestion } from "@cobblr/platform-contract/stock-write";
import { openRecordPath } from "@cobblr/platform-contract/instance-detail";
import { countOf } from "@cobblr/platform-contract/plural";
import { sql } from "kysely";
import { registerNumberCheck, numberRecordPages, numberDifferences, notCompared, amountsAgree, STILL_FINISHING } from "@cobblr/platform-contract/number-checks";

registerNumberCheck({
  id: "builds.stock", module: "builds",
  requires: ["inventory"],
  dependencyNote: "Inventory is switched off, so builds have no stock to compare with.",
  name: "Build runs and stock",
  compares: "The parts each build used and made, against the stock it moved.",
  limits: "Board assembly, and items added only once a job is judged good, are left out. So are items you deleted and items another system counts.",
  async run(context) {
    const differences = numberDifferences();
    type Plan = { outputPartId?: string; outputQty?: number; deferOutput?: boolean; output?: { operationId?: string; partId: string; unmade?: number }; returned?: { part_id: string; quantity?: number }[]; parts?: { part_id: string; operationId: string }[] };
    for await (const runs of numberRecordPages(context, sql<{ id: string; build_id: string; status: string; recent: boolean; plan: Plan | null; reverses_run_id: string | null; output_operation_id: string | null }>`select id::text, build_id::text, status, built_at > now() - ${STILL_FINISHING} as recent, plan, reverses_run_id, output_operation_id from builds_runs`)) {
      const bad = new Set(runs.filter(r => r.status !== "done" && !r.recent).map(r => r.id));
      // Only a run with a saved plan drew its parts under its own id.
      const ids = runs.filter(r => r.plan).map(r => r.id);
      if (ids.length) for await (const inputs of numberRecordPages(context, sql<{ id: string; run_id: string; part_id: string; quantity: string }>`
        select id::text, run_id::text, part_id::text, quantity
        from builds_run_inputs where run_id::text in (${sql.join(ids)})`)) {
        const answers = await readStockReceipts(context.db, inputs.map(i => ({ operationKey: i.run_id, partId: i.part_id })));
        inputs.forEach((input, i) => { if (answers[i]!.comparable && !amountsAgree(-Number(answers[i]!.delta ?? 0), input.quantity)) bad.add(input.run_id); });
      }
      const asks: { runId: string; questions: StockReceiptQuestion[] }[] = [];
      for (const run of runs) {
        const plan = run.plan;
        if (run.status !== "done") continue;
        if (plan?.outputPartId && !plan.deferOutput && !run.reverses_run_id && plan.outputQty !== 0)
          asks.push({ runId: run.id, questions: run.output_operation_id ? [{ operationId: run.output_operation_id, partId: plan.outputPartId }] : [] });
        if (plan?.output?.operationId && plan.output.unmade !== 0) asks.push({ runId: run.id, questions: [{ operationId: plan.output.operationId, partId: plan.output.partId }] });
        for (const returned of plan?.returned ?? []) {
          if (returned.quantity === 0) continue;
          const parts = plan?.parts?.filter(p => p.part_id === returned.part_id && p.operationId) ?? [];
          asks.push({ runId: run.id, questions: parts.map(p => ({ operationId: p.operationId, partId: returned.part_id })) });
        }
      }
      const questions = asks.flatMap((ask, index) => ask.questions.map(question => ({ index, question })));
      const confirmed = new Set<number>();
      for (let offset = 0; offset < questions.length; offset += 500) {
        context.signal.throwIfAborted();
        const batch = questions.slice(offset, offset + 500);
        const answers = await readStockReceipts(context.db, batch.map(a => a.question));
        batch.forEach((ask, i) => { if (answers[i]!.receipt || !answers[i]!.comparable) confirmed.add(ask.index); });
      }
      asks.forEach((ask, index) => { if (!confirmed.has(index)) bad.add(ask.runId); });
      for (const run of runs) if (bad.has(run.id)) differences.add({ id: run.id, label: "Build run", href: openRecordPath("builds:build", run.build_id) });
    }
    // One that never finished is already a difference above.
    const older = await sql<{ n: number }>`select count(*)::int as n from builds_runs where status = 'done' and plan is null and not jsonb_exists(coalesce(consumed, '{}'::jsonb), 'assembly_order_id')`.execute(context.db);
    const n = older.rows[0]!.n;
    return { ...differences.result, ...notCompared(n, one =>
      `${countOf(n, "older build run")} did not save what ${one ? "it" : "they"} moved, so there is nothing to compare.`) };
  },
});
