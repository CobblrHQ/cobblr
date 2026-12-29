import type { LineOutcome } from "@cobblr/platform-contract/script-plan";
import type { WriteOutcome } from "./chat-ledger.js";

export interface UndoPlanDeps {
  isUndone(id: string): Promise<boolean>;
  undo(id: string): Promise<WriteOutcome>;
}

export async function undoPlanLines(lines: readonly LineOutcome[], deps: UndoPlanDeps) {
  const results: Array<{ line: number; summary: string; ok: boolean; message: string }> = [];
  const changes = lines.flatMap((line) => line.parts?.length ? line.parts.map((part) => ({ ...line, ledger_id: part.ledger_id, undoable: part.undoable, summary: part.summary })) : [line]);
  for (const line of [...changes].reverse()) {
    if (line.state !== "done" || !line.undoable || !line.ledger_id) continue;
    try {
      const run = async () => {
        if (await deps.isUndone(line.ledger_id!)) return { ok: true, message: "Already put back." };
        const r = await deps.undo(line.ledger_id!);
        if (!r.ok || r.waiting) throw new Error(r.message);
        return r;
      };
      const result = await run();
      results.push({ line: line.line, summary: line.summary, ok: true, message: result.message });
    } catch (err) {
      results.push({ line: line.line, summary: line.summary, ok: false, message: err instanceof Error ? err.message : String(err) });
    }
  }
  return { ok: results.every((r) => r.ok), results };
}
