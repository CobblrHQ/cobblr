// How many pieces to check, and whether what was measured is good. Pure: the
// server judges with it, and the form shows the same verdict while you type (so
// no schema library here; the shapes are checked in schema.ts).

import type { Characteristic, Reading, Sampling } from "./schema.js";

export type { Characteristic, Reading, Sampling } from "./schema.js";


/** Sample size by lot size: the single-sampling sizes of general inspection
 *  level II (ANSI/ASQ Z1.4, ISO 2859-1). The allowed failures are the plan's
 *  own `accept`, not an AQL column: zero unless somebody decides otherwise. */
const BY_LOT: ReadonlyArray<readonly [upTo: number, sample: number]> = [
  [8, 2], [15, 3], [25, 5], [50, 8], [90, 13], [150, 20], [280, 32], [500, 50], [1_200, 80],
  [3_200, 125], [10_000, 200], [35_000, 315], [150_000, 500], [500_000, 800], [Infinity, 1_250],
];

/** How many pieces a lot of this size needs checked. Never more than there are. */
export function sampleSize(s: Sampling, lotSize: number | null): number {
  const lot = lotSize && lotSize > 0 ? lotSize : null;
  if (s.rule === "first" || s.rule === "final") return 1;
  if (lot === null) return 1;
  if (s.rule === "all") return lot;
  if (s.rule === "every") return Math.ceil(lot / s.every!);
  return Math.min(lot, BY_LOT.find(([upTo]) => lot <= upTo)![1]);
}

export interface JudgedReading extends Reading {
  pass: boolean;
  /** Why it failed, in words: "1.4 mils is under 2". */
  why?: string;
}

export type Verdict =
  | { ok: true; result: "pass" | "fail"; readings: JudgedReading[]; failedPieces: number }
  | { ok: false; error: string };

const said = (n: number, unit?: string) => `${Math.round(n * 1e6) / 1e6}${unit ? ` ${unit}` : ""}`;

function outside(c: Characteristic, n: number): string | null {
  if (c.min !== undefined && n < c.min) return `${said(n, c.unit)} is under ${said(c.min)}`;
  if (c.max !== undefined && n > c.max) return `${said(n, c.unit)} is over ${said(c.max)}`;
  return null;
}

/** One reading against its limits; an error when it is not a whole answer. */
export function judgeReading(c: Characteristic, r: Reading): { pass: boolean; why?: string } | { error: string } {
  if (c.type === "measure") {
    const v = r.values ?? [];
    if (v.length !== c.points) return { error: `${c.name} on piece ${r.piece} needs ${c.points} ${c.points === 1 ? "reading" : "readings"}, and has ${v.length}.` };
    const wrong = c.judge === "average" ? outside(c, v.reduce((a, b) => a + b, 0) / v.length) : (v.map((n) => outside(c, n)).find((w) => w !== null) ?? null);
    return wrong ? { pass: false, why: c.judge === "average" ? `the average, ${wrong}` : wrong } : { pass: true };
  }
  if (c.type === "pass_fail") {
    if (typeof r.value !== "boolean") return { error: `${c.name} on piece ${r.piece} needs a pass or a fail.` };
    return r.value ? { pass: true } : { pass: false, why: "did not pass" };
  }
  if (typeof r.value !== "string" || !c.choices?.includes(r.value)) return { error: `${c.name} on piece ${r.piece} needs one of ${c.choices?.join(", ")}.` };
  return c.accept?.includes(r.value) ? { pass: true } : { pass: false, why: r.value };
}

/** The whole inspection. Every required check on every sampled piece must be
 *  answered: a missing reading is refused, never read as good. */
export function judge(list: readonly Characteristic[], readings: readonly Reading[], sample: number, accept = 0): Verdict {
  const byKey = new Map(list.map((c) => [c.key, c]));
  const seen = new Set<string>();
  const judged: JudgedReading[] = [];
  for (const r of readings) {
    const c = byKey.get(r.key);
    if (!c) return { ok: false, error: `This plan has no check called ${r.key}. Its checks are ${list.map((x) => x.key).join(", ")}.` };
    if (r.piece > sample) return { ok: false, error: `Piece ${r.piece} is past the ${sample} to be checked.` };
    if (seen.has(`${r.piece}:${r.key}`)) return { ok: false, error: `${c.name} is recorded twice on piece ${r.piece}.` };
    seen.add(`${r.piece}:${r.key}`);
    const one = judgeReading(c, r);
    if ("error" in one) return { ok: false, error: one.error };
    judged.push({ ...r, ...one });
  }
  for (let piece = 1; piece <= sample; piece++) {
    const missing = list.find((c) => c.required && !seen.has(`${piece}:${c.key}`));
    if (missing) return { ok: false, error: `${missing.name} is not recorded on piece ${piece}${sample > 1 ? ` of ${sample}` : ""}.` };
  }
  const failedPieces = new Set(judged.filter((r) => !r.pass).map((r) => r.piece)).size;
  return { ok: true, result: failedPieces > accept ? "fail" : "pass", readings: judged, failedPieces };
}

/** "Film thickness: 1.4 mils is under 2 (piece 1)", for a hold's reason. */
export function failureSentence(list: readonly Characteristic[], readings: readonly JudgedReading[]): string {
  const bad = readings.filter((r) => !r.pass);
  const parts = bad.slice(0, 3).map((r) => `${list.find((c) => c.key === r.key)?.name ?? r.key}: ${r.why}`);
  return `${parts.join("; ")}${bad.length > 3 ? `, and ${bad.length - 3} more` : ""}`;
}

export const DISPOSITIONS = ["use_as_is", "rework", "return_to_vendor", "scrap"] as const;
export type Disposition = (typeof DISPOSITIONS)[number];
export const DISPOSITION_WORDS: Record<Disposition, string> = {
  use_as_is: "Use as is",
  rework: "Rework",
  return_to_vendor: "Return to vendor",
  scrap: "Scrap",
};

const padded = (prefix: string, n: number) => `${prefix}-${String(n).padStart(4, "0")}`;
export const holdNumber = (n: number) => padded("HOLD", n);
export const ncrNumber = (n: number) => padded("NCR", n);
export const inspectionNumber = (n: number) => padded("INSP", n);
export const certificateNumber = (n: number) => padded("COC", n);

/** The jobs that are evidence for an order line. A job that makes no stocked part
 *  (a customer's own part, coated or machined) is evidence for every line it was
 *  made for; one that makes a part is evidence only for lines of that part. */
export function makersFor<J extends { output_part_id: string | null }>(jobs: readonly J[], partId: string | null): J[] {
  return jobs.filter((j) => (j.output_part_id ? j.output_part_id === partId : true));
}
