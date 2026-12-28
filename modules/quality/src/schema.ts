// The shapes of a plan and of a reading, as they are checked on the way in.

import { z } from "zod";

export const SAMPLING_RULES = ["first", "every", "final", "all", "table"] as const;

export const Sampling = z.object({
  /** first: one piece before the run. every: one in every N, from the first.
   *  final: the last piece. all: each piece. table: by lot size. */
  rule: z.enum(SAMPLING_RULES),
  /** For "every": the N. */
  every: z.number().int().min(1).max(1_000_000).optional(),
  /** Failing pieces a lot may have and still pass. None unless the plan says so. */
  accept: z.number().int().min(0).max(1_000).optional(),
}).refine((s) => s.rule !== "every" || s.every !== undefined, { message: "Say how many pieces apart: one in every 10, for example.", path: ["every"] });
export type Sampling = z.infer<typeof Sampling>;

export const Characteristic = z.object({
  key: z.string().trim().min(1).max(60),
  name: z.string().trim().min(1).max(120),
  type: z.enum(["measure", "pass_fail", "choice"]),
  /** How it is checked: "Cross-hatch, ASTM D3359", "50 double rubs MEK". */
  method: z.string().trim().max(500).optional(),
  required: z.boolean().default(true),
  // measure
  unit: z.string().trim().max(20).optional(),
  nominal: z.number().finite().optional(),
  min: z.number().finite().optional(),
  max: z.number().finite().optional(),
  /** Readings per piece: film thickness at 5 points. */
  points: z.number().int().min(1).max(100).default(1),
  /** each: every reading inside the limits. average: their mean is. */
  judge: z.enum(["each", "average"]).default("each"),
  // choice
  choices: z.array(z.string().trim().min(1).max(120)).max(50).optional(),
  /** The choices that pass. */
  accept: z.array(z.string().trim().min(1).max(120)).max(50).optional(),
}).superRefine((c, ctx) => {
  if (c.type === "measure") {
    if (c.min === undefined && c.max === undefined) ctx.addIssue({ code: "custom", path: ["min"], message: `${c.name} needs a lowest or a highest value, or nothing could fail.` });
    if (c.min !== undefined && c.max !== undefined && c.min > c.max) ctx.addIssue({ code: "custom", path: ["max"], message: `${c.name}: the lowest value is above the highest.` });
  }
  if (c.type === "choice") {
    if (!c.choices?.length) ctx.addIssue({ code: "custom", path: ["choices"], message: `${c.name} needs its choices.` });
    if (!c.accept?.length) ctx.addIssue({ code: "custom", path: ["accept"], message: `${c.name}: say which choices pass.` });
    else if (c.accept.some((a) => !c.choices?.includes(a))) ctx.addIssue({ code: "custom", path: ["accept"], message: `${c.name}: a passing choice is not one of its choices.` });
  }
});
export type Characteristic = z.infer<typeof Characteristic>;

export const Characteristics = z.array(Characteristic).min(1, "Add at least one thing to check.").max(100).superRefine((list, ctx) => {
  const seen = new Set<string>();
  list.forEach((c, i) => {
    if (seen.has(c.key)) ctx.addIssue({ code: "custom", path: [i, "key"], message: `Two checks share the key ${c.key}.` });
    seen.add(c.key);
  });
});

/** One check on one piece, as recorded. */
export const Reading = z.object({
  key: z.string().trim().min(1).max(60),
  /** Which piece of the sample, from 1. */
  piece: z.number().int().min(1).max(100_000).default(1),
  /** measure: the readings, one per point. */
  values: z.array(z.number().finite()).max(100).optional(),
  /** pass_fail: true or false. choice: the choice. */
  value: z.union([z.boolean(), z.string().trim().max(120)]).optional(),
  /** The gauge or tool it was read with: any record. */
  gauge: z.object({ kind: z.string().max(120), id: z.string().max(200), title: z.string().max(300).optional() }).nullable().optional(),
  note: z.string().trim().max(1_000).nullable().optional(),
});
export type Reading = z.infer<typeof Reading>;

