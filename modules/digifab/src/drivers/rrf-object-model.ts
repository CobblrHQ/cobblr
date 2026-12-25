// RepRapFirmware 3 answers `rr_model`, its object model; 3.6 refuses the old
// `rr_status` outright ("Unknown request"), and 2.x has no object model. Which
// one is read is decided by what the board answers, not by its version string.
// The object model is turned into the rr_status report the duet manifest
// already reads, so the manifest's paths serve both.

/** An HTTP read of one rr_ path. Rejects only when the board cannot be reached. */
export type RrfGet = (pathAndQuery: string) => Promise<Response>;

const LETTER: Record<string, string> = {
  idle: "I", processing: "P", simulating: "M", pausing: "D", paused: "S", resuming: "R",
  cancelling: "A", busy: "B", changingTool: "T", halted: "H", off: "O", updating: "F",
  starting: "C", disconnected: "O",
};

interface Heater { current?: number; active?: number }

async function modelKey(get: RrfGet, key: string): Promise<unknown> {
  const res = await get(`/rr_model?key=${key}&flags=d99vn`);
  if (!res.ok) return null;
  return ((await res.json().catch(() => null)) as { result?: unknown } | null)?.result ?? null;
}

/** The rr_status-shaped report read from the object model, or null when this
 *  board does not answer one. `temps.current` is [bed, nozzle], as the
 *  manifest reads it. */
export async function statusFromModel(get: RrfGet): Promise<Record<string, unknown> | null> {
  const state = (await modelKey(get, "state")) as { status?: unknown; currentTool?: number } | null;
  if (typeof state?.status !== "string") return null;
  const heat = ((await modelKey(get, "heat")) ?? {}) as { heaters?: (Heater | null)[]; bedHeaters?: number[]; chamberHeaters?: number[] };
  const tools = ((await modelKey(get, "tools")) ?? []) as ({ number?: number; heaters?: number[]; active?: number[] } | null)[];
  const status = LETTER[state.status] ?? "";
  const job = ("PMDSRABTI".includes(status || "-") ? await modelKey(get, "job") : null) as
    | { lastFileCancelled?: boolean; lastFileAborted?: boolean; file?: { size?: number }; filePosition?: number; timesLeft?: { file?: number } }
    | null;

  const heater = (index: number | undefined) => (index != null && index >= 0 ? heat.heaters?.[index] ?? undefined : undefined);
  const tool = tools.find((t) => t && t.number === state.currentTool) ?? tools.find((t) => !!t);
  const nozzle = heater(tool?.heaters?.[0]);
  const bed = heater(heat.bedHeaters?.find((h) => h >= 0));
  const chamber = heater(heat.chamberHeaters?.find((h) => h >= 0));
  const size = job?.file?.size;
  // Idle again after a print that was cancelled (3.6; an older board says it only in words, see stoppedInWords).
  const cut = status === "I" && !!(job?.lastFileCancelled || job?.lastFileAborted);
  return {
    status,
    temps: {
      ...(bed ? { bed: { current: bed.current, active: bed.active } } : {}),
      ...(chamber ? { chamber: { current: chamber.current, active: chamber.active } } : {}),
      current: [bed?.current ?? null, nozzle?.current ?? null],
      tools: { active: [[tool?.active?.[0] ?? null]] },
    },
    ...(cut ? { fractionPrinted: 0 } : {}),
    ...(status !== "I" && size && typeof job?.filePosition === "number" ? { fractionPrinted: Math.min(1, job.filePosition / size) } : {}),
    ...(typeof job?.timesLeft?.file === "number" ? { timesLeft: { file: job.timesLeft.file } } : {}),
  };
}

/** What a board before 3.6 says about a print that was cut short. Nothing in its status does, and once read it is gone. */
export const stoppedInWords = (said: string): boolean => /cancelled printing file/i.test(said);

/** An `rr_status` report of 2.x: it counts a print to 100, the object model to 1. Idle, its 0 is no print at all. */
export function oldStatus(report: unknown): unknown {
  const r = report as { status?: unknown; fractionPrinted?: unknown } | null;
  if (r?.status === "I") return { ...r, fractionPrinted: undefined };
  return typeof r?.fractionPrinted === "number" ? { ...r, fractionPrinted: Math.max(0, Math.min(1, r.fractionPrinted / 100)) } : report;
}
