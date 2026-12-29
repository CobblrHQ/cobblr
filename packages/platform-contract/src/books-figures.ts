// What a module's own records add up to, so whoever keeps the books can say
// where the two disagree. A module registers once, at boot, and only ever
// reads; nothing here changes a record on either side.

export interface FigureRecord {
  /** The record's own id: what the books' entries carry as their source. */
  id: string;
  name: string;
  amount: number;
  /** Absent means the workspace's currency. */
  currency?: string | null;
}

export interface BooksFigure {
  key: "stock" | "customers_owe" | "received" | (string & {});
  label: string;
  /** The module that owns the records; a workspace without it is not asked. */
  module: string;
  /** The ledger account the records should add up to. */
  account: "inventory_asset" | "receivable" | "received_not_billed";
  /** How the books are read record by record. `open_items`: what is open on
   *  the books' items for each order, by the order's id. `sources`: the
   *  account's lines from these source kinds, by source id. With neither, only
   *  the totals are compared. */
  openItems?: boolean;
  sources?: readonly string[];
  /** The account is owed by the shop, so it grows with a credit. */
  credit?: boolean;
  read(orgId: string, since: string): Promise<FigureRecord[]>;
}

const figures = new Map<string, BooksFigure>();

export function registerBooksFigure(figure: BooksFigure): void {
  figures.set(figure.key, figure);
}

export function booksFigures(): BooksFigure[] {
  return [...figures.values()];
}
