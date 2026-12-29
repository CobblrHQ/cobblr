// What a quantity costs and sells for, from setup and run time. PURE: the
// form prices as it is typed, the server prices what it stores and quotes, and
// both call this one function, so a price on screen is the price on the quote.
//
//   cost    = setup + run (rate x time, by operation) + materials + outside services
//   price   = cost marked up (or at a margin), never below the minimum charge
//   total   = price + one-off charges (engineering, setup, tooling), each its own line
//
// More pieces are started than are sold when a scrap allowance is set, so the
// time, the materials and the services are those of the pieces started.

import { roundMoneyAmount } from "@cobblr/platform-contract/money";
import type { Charge, Material, Operation, Rates, Service } from "./schema.js";

export interface Priceable {
  operations: readonly Operation[];
  materials: readonly Material[];
  services: readonly Service[];
  charges: readonly Charge[];
  scrap_pct: number;
  markup_mode: "markup" | "margin";
  markup_pct: number;
  minimum_charge: number;
  currency: string;
}
export interface PricedOperation { id: string; name: string; loads: number | null; setup_minutes: number; run_minutes: number; rates: Rates; setup_cost: number; run_cost: number; cost: number }
export interface PricedMaterial { id: string; name: string; unit: string; quantity: number; cost: number }
export interface QuantityPrice {
  qty: number;
  /** Pieces started, the scrap allowance included. */
  started: number;
  operations: PricedOperation[];
  materials: PricedMaterial[];
  setup_cost: number;
  run_cost: number;
  material_cost: number;
  service_cost: number;
  cost: number;
  unit_price: number;
  /** The pieces: unit_price x qty. */
  parts_price: number;
  minimum_applied: boolean;
  charges: number;
  total: number;
  /** Price less cost, one-off charges left out of both. */
  profit: number;
  profit_pct: number | null;
}

const NO_RATES: Rates = { labour_rate: 0, machine_rate: 0, setup_rate: null };
const HOUR = 60;

/** Binary arithmetic leaves 12.000000000002 for 12; that must not round up to 12.01, nor start a 13th load. */
const settle = (n: number) => Number(n.toPrecision(12));

/** The pieces started to end with `qty` good ones. */
export function piecesStarted(qty: number, scrapPct: number): number {
  return Math.ceil(settle(qty / (1 - scrapPct / 100)));
}

/** How many decimals a unit price is quoted to: the currency's own, and four when a piece costs under one. */
function unitDecimals(unit: number, currency: string): number {
  const own = roundMoneyAmount(0.001, currency) === 0.001 ? 3 : roundMoneyAmount(0.01, currency) === 0.01 ? 2 : 0;
  return unit < 1 && own > 0 ? Math.max(own, 4) : own;
}

/** Rounded UP, so a rounded price is never below the minimum charge or the margin asked for. */
export function quotedUnitPrice(unit: number, currency: string): number {
  const by = 10 ** unitDecimals(unit, currency);
  return Math.ceil(settle(unit * by)) / by;
}

export function materialPerPiece(m: Pick<Material, "basis" | "qty_per_piece" | "area_per_piece" | "coverage" | "efficiency_pct">): number {
  if (m.basis === "each") return m.qty_per_piece;
  return (m.area_per_piece ?? 0) / ((m.coverage ?? Infinity) * (m.efficiency_pct / 100));
}

export function operationMinutes(o: Pick<Operation, "basis" | "run_minutes" | "pieces_per_load">, pieces: number): { loads: number | null; run: number } {
  if (o.basis === "piece") return { loads: null, run: o.run_minutes * pieces };
  // A part-filled oven takes as long as a full one.
  const loads = Math.ceil(settle(pieces / (o.pieces_per_load ?? 1)));
  return { loads, run: loads * o.run_minutes };
}

export function costOfMinutes(rates: Rates, m: { setup: number; labour: number; machine: number }): { setup: number; run: number } {
  return {
    setup: (m.setup / HOUR) * (rates.setup_rate ?? rates.labour_rate),
    run: (m.labour / HOUR) * rates.labour_rate + (m.machine / HOUR) * rates.machine_rate,
  };
}

/** An operation's rates: those it was quoted at, else its work centre's as they are now. */
export function ratesFrom(centres: ReadonlyArray<Rates & { id: string; rate_missing?: boolean }>): (o: Operation) => Rates | null {
  const by = new Map(centres.map((c) => [c.id, c]));
  return (o) => {
    if (o.rates) return o.rates;
    const c = o.work_centre_id ? by.get(o.work_centre_id) : undefined;
    return c && !c.rate_missing ? { labour_rate: c.labour_rate, machine_rate: c.machine_rate, setup_rate: c.setup_rate } : null;
  };
}

/** `ratesOf` answers an operation's work centre's rates; a quoted estimate carries its own. */
export function priceQuantity(e: Priceable, qty: number, ratesOf: (o: Operation) => Rates | null): QuantityPrice {
  const started = piecesStarted(qty, e.scrap_pct);
  const operations = e.operations.map((o): PricedOperation => {
    const rates = ratesOf(o) ?? NO_RATES;
    const { loads, run } = operationMinutes(o, started);
    const c = costOfMinutes(rates, { setup: o.setup_minutes, labour: run, machine: run });
    return { id: o.id, name: o.name, loads, setup_minutes: o.setup_minutes, run_minutes: run, rates, setup_cost: c.setup, run_cost: c.run, cost: c.setup + c.run };
  });
  const materials = e.materials.map((m): PricedMaterial => {
    const quantity = materialPerPiece(m) * started;
    return { id: m.id, name: m.name, unit: m.unit, quantity, cost: quantity * m.unit_cost };
  });
  const sum = (ns: number[]) => ns.reduce((a, b) => a + b, 0);
  const setup_cost = sum(operations.map((o) => o.setup_cost));
  const run_cost = sum(operations.map((o) => o.run_cost));
  const material_cost = sum(materials.map((m) => m.cost));
  const service_cost = sum(e.services.map((s) => s.lot_cost + s.cost_per_piece * started));
  const cost = setup_cost + run_cost + material_cost + service_cost;
  const wanted = e.markup_mode === "margin" ? cost / (1 - e.markup_pct / 100) : cost * (1 + e.markup_pct / 100);
  const minimum_applied = settle(wanted) < e.minimum_charge;
  const unit_price = quotedUnitPrice(Math.max(wanted, e.minimum_charge) / qty, e.currency);
  const parts_price = roundMoneyAmount(unit_price * qty, e.currency);
  const charges = roundMoneyAmount(sum(e.charges.map((c) => c.amount)), e.currency);
  const profit = parts_price - cost;
  return {
    qty, started, operations, materials, setup_cost, run_cost, material_cost, service_cost, cost, unit_price, parts_price, minimum_applied, charges,
    total: roundMoneyAmount(parts_price + charges, e.currency), profit, profit_pct: parts_price > 0 ? (profit / parts_price) * 100 : null,
  };
}

/** Why this cannot be quoted yet, in words; empty when it can. A price with a hole in it reads as a low price. */
export function whatIsMissing(e: Pick<Priceable, "operations" | "materials" | "services"> & { quantities: readonly number[] }, ratesOf: (o: Operation) => Rates | null): string[] {
  const out: string[] = [];
  if (!e.quantities.length) out.push("Add at least one quantity to price.");
  if (!e.operations.length && !e.materials.length && !e.services.length) out.push("Add the operations, materials or outside services this takes.");
  for (const o of e.operations) {
    if (!ratesOf(o)) out.push(o.work_centre_id ? `The work centre for ${o.name} has no effective rate. Set a dated rate or choose another.` : `Choose a work centre for ${o.name}, so its time has a rate.`);
    else if (o.setup_minutes === 0 && o.run_minutes === 0) out.push(`${o.name} has no setup or run time.`);
  }
  for (const m of e.materials) {
    if (m.unit_cost === 0) out.push(`${m.name} has no cost.`);
    else if (materialPerPiece(m) === 0) out.push(`Say how much ${m.name} a piece takes.`);
  }
  for (const s of e.services) if (s.cost_per_piece === 0 && s.lot_cost === 0) out.push(`${s.name} has no cost.`);
  return out;
}
