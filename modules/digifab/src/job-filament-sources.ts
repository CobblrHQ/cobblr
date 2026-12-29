import { nameColour } from "@cobblr/platform-contract/colour";
import { FilamentSourcesSchema, filamentSourceKey as sourceKey, type FilamentSource, type FilamentSourceOption, type FilamentSourceView } from "@cobblr/platform-contract/filament-sources";
import type { PlateMetadata } from "./library/extract-metadata.js";
import type { MachineDriver } from "./drivers/types.js";
import { ReviewRequired } from "./drivers/job-review.js";

export { filamentSourceKey as sourceKey, filamentSourceAcknowledgement as sourceAcknowledgement } from "@cobblr/platform-contract/filament-sources";

export function filamentSourceView(metadata: PlateMetadata, chosen: unknown, options: FilamentSourceOption[], acknowledged = false): FilamentSourceView {
  const count = Math.max(metadata.filament_g_by_tool?.length ?? 0, metadata.material_by_tool?.length ?? 0, metadata.color_by_tool?.length ?? 0, 1);
  const indices = Array.from({ length: count }, (_, filament) => filament).filter(filament => !metadata.filament_g_by_tool?.some(grams => grams > 0) || (metadata.filament_g_by_tool?.[filament] ?? 0) > 0);
  const filaments = indices.map(filament => ({ filament, material: metadata.material_by_tool?.[filament] || metadata.material || null, colour: metadata.color_by_tool?.[filament] ? nameColour(metadata.color_by_tool[filament]!) : null }));
  const parsed = FilamentSourcesSchema.safeParse(chosen ?? []);
  const sources: FilamentSource[] = parsed.success ? [...parsed.data].sort((a, b) => a.filament - b.filament) : [];
  let problem = parsed.success ? null : "Choose each filament's external holder or AMS unit and tray once.";
  const defaultExternal = parsed.success && sources.length === 0 && filaments.length === 1;
  if (defaultExternal) sources.push({ filament: filaments[0]!.filament, source: "external" });
  if (!problem && (sources.length !== filaments.length || sources.some((source, index) => source.filament !== filaments[index]?.filament))) problem = "Choose a source for every filament in this file before Send.";
  const warnings: string[] = [];
  const gramsBySource = new Map<string, number>();
  for (const source of sources) gramsBySource.set(sourceKey(source), (gramsBySource.get(sourceKey(source)) ?? 0) + (metadata.filament_g_by_tool?.[source.filament] ?? (count === 1 ? metadata.filament_g ?? 0 : 0)));
  for (const source of sources) {
    const option = options.find(option => sourceKey(option.choice) === sourceKey(source));
    const label = source.source === "external" ? "The external holder" : `AMS ${source.unit + 1}, tray ${source.tray + 1}`;
    if (!option || option.present !== false && !option.material && !option.spool) warnings.push(`${label}: contents unknown.`);
    const wanted = filaments.find(filament => filament.filament === source.filament)?.material;
    const mismatch = !!wanted && !!option?.material && wanted.trim().toUpperCase() !== option.material.trim().toUpperCase();
    const grams = gramsBySource.get(sourceKey(source)) ?? 0;
    if (option?.grams_left != null && grams > option.grams_left) {
      const warning = `${label} needs at least ${grams} g; its linked spool has ${option.grams_left} g recorded.`;
      if (!warnings.includes(warning)) warnings.push(warning);
      if (!acknowledged && !problem) problem = warning;
    }
    if (option?.present === false || mismatch) {
      const warning = option?.present === false ? `${label} is empty.` : `${label} is known as ${option!.material}; the file needs ${wanted}.`;
      warnings.push(warning);
      if (!acknowledged && !problem) problem = `${warning} Check it and explicitly acknowledge the loaded material to continue.`;
    }
  }
  return { filaments, options, sources, saved_sources: parsed.success ? parsed.data : [], warnings, problem, default_external: defaultExternal };
}

export async function requireFilamentSourceSupport(driver: MachineDriver, sources: FilamentSource[]): Promise<void> {
  if (sources.some(source => source.source === "ams") && !await driver.supportsAmsSlots?.()) {
    throw new ReviewRequired("This bridge does not declare ams-slots, so it cannot send this job to the chosen AMS trays. Update the bridge or choose the external holder.");
  }
}
