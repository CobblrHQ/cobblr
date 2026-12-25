import type { CobbCounts } from "../lib/api";

/** Each count as a person reads it; one that never happened is left out. */
export function cobbLines(c: CobbCounts): string[] {
  const n = (v: number, one: string, many: string) => `${v} ${v === 1 ? one : many}`;
  const out: string[] = [];
  const answered = c.agreed + c.refused;
  if (answered) out.push(`${n(answered, "change", "changes")} offered and answered: ${c.agreed} confirmed, ${c.refused} refused`);
  if (c.applied_alone) out.push(`${n(c.applied_alone, "change", "changes")} made on Auto: ${c.taken_back ? `${c.taken_back} undone` : "none undone"}`);
  if (c.without_ai) out.push(`${n(c.without_ai, "command", "commands")} run without AI`);
  return out;
}

export function HowCobbDid({ counts }: { counts: CobbCounts | undefined }) {
  const lines = counts ? cobbLines(counts) : [];
  if (!lines.length) return null;
  return (
    <div className="mt-3 border-t border-line pt-3 dark:border-slate-700">
      <h3 className="text-[10px] uppercase tracking-widest text-accent">Cobb's changes</h3>
      <ul className="mt-1 space-y-0.5 text-xs text-muted">
        {lines.map((l) => (
          <li key={l}>{l}</li>
        ))}
      </ul>
    </div>
  );
}
