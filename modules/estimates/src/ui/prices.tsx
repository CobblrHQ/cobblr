// The price at each quantity, side by side: what a quantity costs, what it
// sells for, and what the setup does to a small one.

import type { QuantityPrice } from "./api.js";
import { amount, each, money } from "./bits.js";

const ROWS: Array<[string, (p: QuantityPrice) => number]> = [
  ["Setup", (p) => p.setup_cost],
  ["Run time", (p) => p.run_cost],
  ["Materials", (p) => p.material_cost],
  ["Outside services", (p) => p.service_cost],
];

export function PriceTable({ prices, currency, marked }: { prices: readonly QuantityPrice[]; currency: string; marked?: number | null }) {
  if (!prices.length) return <p className="text-sm text-muted">Add a quantity to see its price.</p>;
  const cell = "px-2 py-1.5 text-right tabular-nums whitespace-nowrap";
  const head = "sticky left-0 bg-surface dark:bg-slate-900 px-2 py-1.5 text-left font-normal text-muted";
  const shown = ROWS.filter(([, of]) => prices.some((p) => of(p) > 0));
  const note = prices.filter((p) => p.minimum_applied).map((p) => amount(p.qty));
  return (
    <div className="space-y-1">
      <div className="overflow-x-auto rounded border border-line dark:border-slate-700">
        <table data-testid="price-table" className="w-full text-sm text-content dark:text-mortar-100">
          <thead>
            <tr className="border-b border-line dark:border-slate-700">
              <th scope="col" className={head}>Pieces</th>
              {prices.map((p) => <th key={p.qty} scope="col" className={`${cell} font-medium`}>{amount(p.qty)}{marked === p.qty && <span className="block text-xs font-normal text-accent">chosen</span>}</th>)}
            </tr>
          </thead>
          <tbody>
            <tr className="font-medium"><th scope="row" className={head}>Price each</th>{prices.map((p) => <td key={p.qty} data-testid={`unit-price-${p.qty}`} className={cell}>{each(p.unit_price, currency)}</td>)}</tr>
            {prices.some((p) => p.charges > 0) && <tr><th scope="row" className={head}>One-off charges</th>{prices.map((p) => <td key={p.qty} className={cell}>{money(p.charges, currency)}</td>)}</tr>}
            <tr className="border-b border-line font-medium dark:border-slate-700"><th scope="row" className={head}>Total</th>{prices.map((p) => <td key={p.qty} data-testid={`total-${p.qty}`} className={cell}>{money(p.total, currency)}</td>)}</tr>
            {shown.map(([name, of]) => <tr key={name} className="text-muted"><th scope="row" className={head}>{name}</th>{prices.map((p) => <td key={p.qty} className={cell}>{money(of(p), currency)}</td>)}</tr>)}
            <tr><th scope="row" className={head}>Your cost</th>{prices.map((p) => <td key={p.qty} className={cell}>{money(p.cost, currency)}</td>)}</tr>
            <tr><th scope="row" className={head}>Profit</th>{prices.map((p) => <td key={p.qty} className={cell}>{money(p.profit, currency)}{p.profit_pct !== null && <span className="block text-xs text-muted">{amount(p.profit_pct, 1)}%</span>}</td>)}</tr>
          </tbody>
        </table>
      </div>
      {note.length > 0 && <p className="text-xs text-muted">The minimum charge sets the price at {note.join(", ")}.</p>}
    </div>
  );
}
