import { readLocaleNumber } from "@cobblr/platform-contract/locale-number";

export type StockCount = { count: number; estimate: boolean } | { count: null; estimate: false };

export function readStockCount(raw: string, locale?: string): StockCount {
  let text = raw.trim();
  const estimate = /^(?:about|around|circa|approx\.?|ca\.?)\s*|^~/i;
  const approximate = estimate.test(text) || /\+$/.test(text);
  text = text.replace(/^(?:(?:about|around|circa|approx\.?|ca\.?)\s*|~\s*)/i, "").replace(/\+$/, "").replace(/\s*(?:pcs|pieces|each)\.?$/i, "").trim();
  const count = readLocaleNumber(text, locale).value;
  return count !== null && count >= 0 ? { count, estimate: approximate } : { count: null, estimate: false };
}
