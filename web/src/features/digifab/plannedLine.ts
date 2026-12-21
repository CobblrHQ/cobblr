import type { DigifabPlannedPrint } from "../../lib/api/digifab";

/** One line for a planned print on a printer card: the task, its project, and what it still waits on. */
export function plannedLine(p: Pick<DigifabPlannedPrint, "title" | "project" | "ready" | "waiting_on">): string {
  const where = p.project?.name ? ` · ${p.project.name}` : "";
  return `${p.title}${where}${p.ready ? "" : ` · waiting on ${p.waiting_on.join(", ") || "another task"}`}`;
}

/** What the file's slice says about a planned print, where it does: "3h 20m · 42 g · PLA". */
export function plannedFacts(p: Pick<DigifabPlannedPrint, "estimated_sec" | "filament_g" | "material">): string {
  const parts: string[] = [];
  if (p.estimated_sec) {
    const m = Math.round(p.estimated_sec / 60);
    parts.push(m >= 60 ? `${Math.floor(m / 60)}h${m % 60 ? ` ${m % 60}m` : ""}` : `${Math.max(m, 1)}m`);
  }
  if (p.filament_g) parts.push(`${Math.round(p.filament_g * 10) / 10} g`);
  if (p.material) parts.push(p.material);
  return parts.join(" · ");
}

/** The ids with the one at `from` moved to `to`: what a drag or an up/down press sends. */
export function movedTo(ids: readonly string[], from: number, to: number): string[] {
  const out = [...ids];
  if (from < 0 || from >= out.length || to < 0 || to >= out.length) return out;
  const [one] = out.splice(from, 1);
  out.splice(to, 0, one!);
  return out;
}

/** Why Queue it is off for a planned print, in words, or null when it can be pressed. */
export function queueRefusal(p: Pick<DigifabPlannedPrint, "file" | "ready" | "waiting_on">): string | null {
  if (!p.file) return "Link this task to a print file first (prints-file).";
  if (!p.ready) return `It still waits on ${p.waiting_on.join(", ") || "another task"}.`;
  return null;
}
