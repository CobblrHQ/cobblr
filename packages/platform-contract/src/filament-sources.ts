import { z } from "zod";

export const FilamentSourceSchema = z.discriminatedUnion("source", [
  z.object({ filament: z.number().int().min(0).max(63), source: z.literal("external") }).strict(),
  z.object({ filament: z.number().int().min(0).max(63), source: z.literal("ams"), unit: z.number().int().min(0).max(15), tray: z.number().int().min(0).max(3) }).strict(),
]);
export const FilamentSourcesSchema = z.array(FilamentSourceSchema).max(64).refine(
  sources => new Set(sources.map(source => source.filament)).size === sources.length,
  "Choose each file filament once.",
);
export type FilamentSource = z.infer<typeof FilamentSourceSchema>;
export type SourceChoice = Omit<Extract<FilamentSource, { source: "ams" }>, "filament"> | { source: "external" };
export interface FilamentSourceSpool { filament: number; slot: string | null; part_id: string | null }
export interface FilamentSourceOption {
  choice: SourceChoice;
  slot: string | null;
  present: boolean | null;
  material: string | null;
  colour: string | null;
  spool: { id: string; name: string | null } | null;
  grams_left?: number | null;
}
export interface FilamentSourceView {
  automatic_pool?: boolean;
  acknowledgement?: string;
  saved_sources?: FilamentSource[];
  acknowledged_material?: boolean;
  filaments: Array<{ filament: number; material: string | null; colour: string | null }>;
  options: FilamentSourceOption[];
  sources: FilamentSource[];
  warnings: string[];
  problem: string | null;
  default_external: boolean;
}

export function filamentSourceKey(source: SourceChoice): string {
  return source.source === "external" ? "external" : `ams-${source.unit}-${source.tray}`;
}

export function filamentSourceAcknowledgement(view: FilamentSourceView, chosen: FilamentSource[] = view.sources): string {
  const sources: FilamentSource[] = (chosen.length === 0 && view.filaments.length === 1 ? [{ filament: view.filaments[0]!.filament, source: "external" } as const] : [...chosen])
    .sort((a, b) => a.filament - b.filament)
    .map(source => source.source === "external" ? { filament: source.filament, source: source.source } : { filament: source.filament, source: source.source, unit: source.unit, tray: source.tray });
  return JSON.stringify({ filaments: view.filaments, sources, loaded: sources.map(source => view.options.find(option => filamentSourceKey(option.choice) === filamentSourceKey(source)) ?? null) });
}
