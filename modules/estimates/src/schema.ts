import { optionalField } from "@cobblr/platform-contract/optional-fields";
// What an estimate is made of: the shapes the form, the routes, the actions
// and the pricing all read. Lines carry their own ids so a job's step, its
// actual times and the next estimate can name the same line.

import { z } from "zod";
import { readableNameField } from "@cobblr/platform-contract/readable-text";
import { RECORD_NOTES_MAX } from "@cobblr/platform-contract/record-limits";

/** Past these a figure is a typing slip, and on its way to overflowing the sums it joins. */
const MOST_MONEY = 1e9;
const MOST_MINUTES = 1e6;
export const MOST_PIECES = 1e8;

const money = z.number().finite().min(0).max(MOST_MONEY);
const minutes = z.number().finite().min(0).max(MOST_MINUTES);
const pct = z.number().finite().min(0).max(10_000);
const lineId = z.string().trim().min(1).max(100).optional();
const words = (max: number) => z.string().trim().max(max).transform((t) => t || null).nullable().optional();
const day = z.string().date("That is not a day.");

export const Rates = z.object({ labour_rate: money, machine_rate: money, setup_rate: money.nullable() });
export type Rates = z.infer<typeof Rates>;

const Operation = z.object({
  id: lineId,
  name: z.string().trim().min(1, "Name the operation.").max(200),
  work_centre_id: z.string().uuid().nullable().default(null),
  description: words(4000),
  setup_minutes: minutes.default(0),
  /** "piece": run minutes for each piece. "load": minutes for each load of pieces_per_load. */
  basis: z.enum(["piece", "load"]).default("piece"),
  run_minutes: minutes.default(0),
  pieces_per_load: z.number().finite().positive().max(MOST_PIECES).nullable().default(null),
}).refine((o) => o.basis === "piece" || !!o.pieces_per_load, { message: "Say how many pieces go in a load.", path: ["pieces_per_load"] });

const Material = z.object({
  id: lineId,
  name: z.string().trim().min(1, "Name the material.").max(200),
  part_id: z.string().uuid().nullable().default(null),
  unit: z.string().trim().max(40).default(""),
  unit_cost: money.default(0),
  /** "each": so much of the unit per piece. "area": a coating, from the area it covers. */
  basis: z.enum(["each", "area"]).default("each"),
  qty_per_piece: z.number().finite().min(0).max(1e9).default(0),
  /** Area of one piece, in the unit coverage is given in (square feet). */
  area_per_piece: z.number().finite().min(0).max(1e9).nullable().default(null),
  /** Area one unit covers at the thickness wanted, were none lost (square feet per pound). */
  coverage: z.number().finite().positive().max(1e9).nullable().default(null),
  /** How much of what is sprayed stays on the part. */
  efficiency_pct: z.number().finite().positive().max(100).default(100),
}).refine((m) => m.basis === "each" || (m.area_per_piece !== null && m.coverage !== null), { message: "A coating needs the area of a piece and the coverage.", path: ["coverage"] });

const Service = z.object({
  id: lineId,
  name: z.string().trim().min(1, "Name the outside service.").max(200),
  vendor: words(200),
  cost_per_piece: money.default(0),
  lot_cost: money.default(0),
});

const Charge = z.object({
  id: lineId,
  name: z.string().trim().min(1, "Name the charge.").max(200),
  kind: z.enum(["engineering", "setup", "tooling", "other"]).default("other"),
  amount: money,
});

export type Operation = z.infer<typeof Operation> & { id: string; rates?: Rates | null };
export type Material = z.infer<typeof Material> & { id: string };
export type Service = z.infer<typeof Service> & { id: string };
export type Charge = z.infer<typeof Charge> & { id: string };

const estimateFields = {
  customer_id: z.string().uuid().nullable(),
  customer_name: words(200),
  customer_email: z.string().trim().max(320).refine((t) => !t || z.string().email().safeParse(t).success, "That is not an email address.").transform((t) => t || null).nullable(),
  part_id: z.string().uuid().nullable(),
  part_number: words(200),
  customer_part: z.boolean(),
  description: words(4000),
  quantities: z.array(z.number().int("A quantity is a whole number.").positive().max(MOST_PIECES)).max(12).transform((q) => [...new Set(q)].sort((a, b) => a - b)),
  operations: z.array(Operation).max(100),
  materials: z.array(Material).max(100),
  services: z.array(Service).max(50),
  charges: z.array(Charge).max(50),
  scrap_pct: z.number().finite().min(0).max(95),
  markup_mode: z.enum(["markup", "margin"]),
  markup_pct: pct,
  minimum_charge: money,
  valid_until: day.nullable(),
  customer_po: words(200),
  notes: z.string().max(RECORD_NOTES_MAX).nullable(),
  metadata: z.record(z.unknown()),
};
const marginBelowHundred = (v: { markup_mode?: string; markup_pct?: number }) => v.markup_mode !== "margin" || (v.markup_pct ?? 0) < 100;
const marginSays = { message: "A margin is below 100 percent.", path: ["markup_pct"] };

export const EstimateUpdate = z.object({ part_name: readableNameField(200), ...estimateFields }).partial().refine(marginBelowHundred, marginSays);
export const EstimateCreate = z.object({ part_name: readableNameField(200), ...z.object(estimateFields).partial().shape }).refine(marginBelowHundred, marginSays);
export type EstimateInput = z.infer<typeof EstimateCreate>;

export const WorkCentreCreate = z.object({
  rate_effective_on: optionalField(day),
  name: readableNameField(200),
  description: words(2000),
  basis: z.enum(["piece", "load"]).optional(),
  labour_rate: money.optional(),
  machine_rate: money.optional(),
  setup_rate: money.nullable().optional(),
  pieces_per_load: z.number().finite().positive().max(MOST_PIECES).nullable().optional(),
  load_minutes: minutes.nullable().optional(),
  stations: z.number().int().positive().max(1000).optional(),
  hours_per_day: z.number().finite().positive().max(24).nullable().optional(),
  active: z.boolean().optional(),
  notes: z.string().max(RECORD_NOTES_MAX).nullable().optional(),
  metadata: z.record(z.unknown()).optional(),
});
export const WorkCentreUpdate = WorkCentreCreate.partial();

export const QuoteBody = z.object({
  quantity: z.number().int().positive().max(MOST_PIECES),
  tax_rate: z.number().min(0).max(100).default(0),
  /** The answer to "which customer?", for an estimate that only has a typed name. */
  customer_id: z.string().uuid().optional(),
  new_customer: z.boolean().optional(),
});
export const AcceptBody = z.object({
  quantity: z.number().int().positive().max(MOST_PIECES).optional(),
  customer_po: z.string().trim().max(200).optional(),
  due_date: day.nullable().optional(),
});
export const JobCreate = z.object({
  estimate_id: z.string().uuid().optional(),
  qty: z.number().int().positive().max(MOST_PIECES).optional(),
  order_id: z.string().uuid().optional(),
  order_line_id: z.string().uuid().optional(),
  customer_id: z.string().uuid().nullable().optional(),
  customer_name: words(200),
  customer_po: words(200),
  part_id: z.string().uuid().nullable().optional(),
  part_name: readableNameField(200).optional(),
  part_number: words(200),
  customer_part: z.boolean().optional(),
  due_date: day.nullable().optional(),
  notes: z.string().max(RECORD_NOTES_MAX).nullable().optional(),
});
export type JobInput = z.infer<typeof JobCreate>;
export const JobUpdate = z.object({
  customer_po: words(200),
  due_date: day.nullable().optional(),
  notes: z.string().max(RECORD_NOTES_MAX).nullable().optional(),
  metadata: z.record(z.unknown()).optional(),
});
export const CloseBody = z.object({
  /** What was really used of a material nothing in stock counted. */
  materials: z.array(z.object({ id: z.string().min(1).max(100), quantity: z.number().finite().min(0).max(1e9) })).max(100).default([]),
});

/** Lines as they are stored: each with an id, the one it had when it had one. */
export function withLineIds<T extends { id?: string }>(lines: readonly T[], newId: () => string): Array<T & { id: string }> {
  const used = new Set<string>();
  return lines.map((l) => {
    const id = l.id && !used.has(l.id) ? l.id : newId();
    used.add(id);
    return { ...l, id };
  });
}
