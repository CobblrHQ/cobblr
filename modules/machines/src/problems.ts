// A machine's problem, as the engine keeps it. The rules live here, over a
// small store, so the tests run them without a database and the routes, the
// actions and the assistant all end in these same three moves:
//   report it, put the machine back in use (saying what was done), Undo that
//   within 15 minutes.
// Undo puts the SAME problem back open with its ORIGINAL start: how long a
// machine has been down is never lost by a mis-tap.

export const UNDO_WINDOW_MS = 15 * 60_000;
export const MOST_WORDS = 500;

/** The row as kept (0011). */
export interface ProblemRow {
  id: string;
  machine_id: string;
  words: string;
  since: Date;
  reported_by: string | null;
  reported_by_name: string | null;
  cleared_at: Date | null;
  cleared_by: string | null;
  what_was_done: string | null;
  despite: Array<{ user_id: string | null; at: string; what: string }>;
  restored_at: Date | null;
  carried_from: string | null;
}

export interface ProblemStore {
  openOf(machineId: string): Promise<ProblemRow | null>;
  /** Null when the machine already has an open problem (the one-open rule is the database's). */
  insert(row: { machine_id: string; words: string; since: Date; reported_by: string | null; reported_by_name?: string | null; carried_from?: string | null }): Promise<ProblemRow | null>;
  clearOpen(machineId: string, by: { at: Date; user: string | null; what: string; problemId: string }): Promise<ProblemRow | null>;
  lastCleared(machineId: string): Promise<ProblemRow | null>;
  /** Reopen a cleared problem with its original start; null when it is open already or someone reported another since. */
  reopen(id: string, at: Date): Promise<ProblemRow | null>;
  addDespite(id: string, entry: { user_id: string | null; at: string; what: string }): Promise<ProblemRow | null>;
}

export type Refused = { ok: false; status: 404 | 409 | 422; code: string; message: string; problem?: ProblemRow };
export type Moved = { ok: true; problem: ProblemRow };

const words = (v: unknown, most = MOST_WORDS): string => (typeof v === "string" ? v.trim().replace(/\s+/g, " ").slice(0, most) : "");

/** Report a problem on a machine: it stays shown, and starts refused, until someone puts the machine back in use. */
export async function reportProblem(store: ProblemStore, a: { machineId: string; words: unknown; by: string | null; now: Date }): Promise<Moved | Refused> {
  const said = words(a.words);
  if (!said) return { ok: false, status: 422, code: "words_needed", message: "Say what is wrong with the machine." };
  const made = await store.insert({ machine_id: a.machineId, words: said, since: a.now, reported_by: a.by });
  if (made) return { ok: true, problem: made };
  const open = await store.openOf(a.machineId);
  return { ok: false, status: 409, code: "problem_open", message: `This machine already has a problem: ${open?.words ?? "one is open"}. Put it back in use first, or leave it as it is.`, ...(open ? { problem: open } : {}) };
}

/** Put the machine back in use. What was done is kept with the problem: the story of the machine is the engine's. */
export async function putBackInUse(store: ProblemStore, a: { machineId: string; problemId?: unknown; whatWasDone: unknown; by: string | null; now: Date }): Promise<Moved | Refused> {
  const done = words(a.whatWasDone);
  if (!done) return { ok: false, status: 422, code: "what_was_done_needed", message: "Say what was done, so the next person knows." };
  const open = await store.openOf(a.machineId);
  if (!open) return { ok: false, status: 409, code: "no_open_problem", message: "This machine has no open problem." };
  if (a.problemId !== undefined && open.id !== a.problemId) return { ok: false, status: 409, code: "problem_changed", message: "That problem is no longer open. The current problem was left alone." };
  const cleared = await store.clearOpen(a.machineId, { at: a.now, user: a.by, what: done, problemId: open.id });
  if (!cleared) return { ok: false, status: 409, code: "no_open_problem", message: "This machine has no open problem." };
  return { ok: true, problem: cleared };
}

/** Undo putting it back in use: the problem is open again, with the start it always had. */
export async function undoPutBack(store: ProblemStore, a: { machineId: string; problemId?: unknown; now: Date }): Promise<Moved | Refused> {
  const open = await store.openOf(a.machineId);
  if (open) return { ok: false, status: 409, code: "problem_open", message: `This machine has a problem open again: ${open.words}. There is nothing to undo.`, problem: open };
  const last = await store.lastCleared(a.machineId);
  if (!last || !last.cleared_at) return { ok: false, status: 409, code: "nothing_to_undo", message: "No problem was put back in use on this machine, so there is nothing to undo." };
  if (a.problemId !== undefined && last.id !== a.problemId) return { ok: false, status: 409, code: "problem_changed", message: "Another problem has been cleared since. That Undo was left alone." };
  if (a.now.getTime() - last.cleared_at.getTime() > UNDO_WINDOW_MS) return { ok: false, status: 409, code: "undo_expired", message: "The 15 minutes to undo this have passed. If the problem is back, report it again.", problem: last };
  const back = await store.reopen(last.id, a.now);
  if (!back) {
    const now = await store.openOf(a.machineId);
    return { ok: false, status: 409, code: "problem_open", message: "Someone reported a problem on this machine in the meantime, so the earlier one cannot be put back.", ...(now ? { problem: now } : {}) };
  }
  return { ok: true, problem: back };
}

/** Whether Undo is still offered for a cleared problem, and until when. */
export function undoUntil(p: Pick<ProblemRow, "cleared_at">): Date | null {
  return p.cleared_at ? new Date(p.cleared_at.getTime() + UNDO_WINDOW_MS) : null;
}

/** The problem as the API says it, names resolved at read time (a rename shows everywhere). */
export interface Problem {
  id: string;
  machine_id: string;
  words: string;
  since: string;
  open: boolean;
  reported_by: { id: string | null; name: string | null };
  cleared_at: string | null;
  cleared_by: { id: string | null; name: string | null } | null;
  what_was_done: string | null;
  /** Until when Undo is offered; null while it is open. */
  undo_until: string | null;
  restored_at: string | null;
  started_despite: Array<{ at: string; by: { id: string | null; name: string | null }; what: string }>;
}

export function toProblem(row: ProblemRow, names: Record<string, string>, now: Date): Problem {
  const who = (id: string | null, fallback: string | null) => ({ id, name: (id && names[id]) || fallback });
  const until = row.cleared_at ? undoUntil(row) : null;
  return {
    id: row.id,
    machine_id: row.machine_id,
    words: row.words,
    since: row.since.toISOString(),
    open: !row.cleared_at,
    reported_by: who(row.reported_by, row.reported_by_name),
    cleared_at: row.cleared_at?.toISOString() ?? null,
    cleared_by: row.cleared_at ? who(row.cleared_by, null) : null,
    what_was_done: row.what_was_done,
    undo_until: until && until.getTime() > now.getTime() ? until.toISOString() : null,
    restored_at: row.restored_at?.toISOString() ?? null,
    started_despite: row.despite.map((d) => ({ at: d.at, by: who(d.user_id, null), what: d.what })),
  };
}

const DAY = new Intl.DateTimeFormat("en-GB", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" });

/** "Machine down: the Z axis grinds (since Mon 22 Dec, reported by Ada)." The one sentence every screen says. */
export function problemSentence(p: Pick<ProblemRow, "words" | "since" | "reported_by" | "reported_by_name">, names: Record<string, string>): string {
  const by = (p.reported_by && names[p.reported_by]) || p.reported_by_name;
  return `Machine down: ${p.words.replace(/[.\s]+$/, "")} (since ${DAY.format(p.since).replace(",", "")}${by ? `, reported by ${by}` : ""}).`;
}

/** Of the cleared problems read for some machines, the one each could still Undo: cleared within the window,
 *  newest first per machine, and none for a machine that has a problem open (Undo is refused over it). */
export function undoable(cleared: readonly ProblemRow[], openMachineIds: ReadonlySet<string>, now: Date): Map<string, ProblemRow> {
  const out = new Map<string, ProblemRow>();
  for (const r of [...cleared].sort((a, b) => (b.cleared_at?.getTime() ?? 0) - (a.cleared_at?.getTime() ?? 0))) {
    if (!r.cleared_at || openMachineIds.has(r.machine_id) || out.has(r.machine_id)) continue;
    if (now.getTime() - r.cleared_at.getTime() > UNDO_WINDOW_MS) continue;
    out.set(r.machine_id, r);
  }
  return out;
}
