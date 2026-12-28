import { api } from "../../lib/api";

export type LinkableMachine = { id: string; name: string; instLabel: string | null; image: string | null; serial_number?: string | null };

/** Every linkable machine across the machines module's instances (+ the
 *  default), tagged with its instance for clarity in pickers. */
export async function fetchAllMachines(slug: string): Promise<{ items: LinkableMachine[] }> {
  let insts: { instance_name: string; display_name: string; is_default: boolean }[] = [];
  try {
    insts = (await api.listInstances(slug, "machines")).items.map((i) => ({ instance_name: i.instance_name, display_name: i.display_name, is_default: i.is_default }));
  } catch {
    /* quiet: the module may be single-instance, so fall back to the default collection */
  }
  const sources: { name: string | undefined; label: string | null }[] = insts.length
    ? insts.map((i) => ({ name: i.is_default ? undefined : i.instance_name, label: i.is_default ? null : i.display_name }))
    : [{ name: undefined, label: null }];
  const lists = await Promise.all(
    sources.map((s) =>
      api.listMachines(slug, s.name).then((r) => r.items.map((m) => ({ id: m.id, name: m.name, instLabel: s.label, image: m.image_path ?? null, serial_number: m.serial_number }))).catch(() => [] as LinkableMachine[]),
    ),
  );
  const seen = new Set<string>();
  const items: LinkableMachine[] = [];
  for (const m of lists.flat()) if (!seen.has(m.id)) { seen.add(m.id); items.push(m); }
  return { items };
}

export function machinesWithSerial(machines: readonly LinkableMachine[], serial: string): LinkableMachine[] {
  const wanted = serial.trim().toLowerCase();
  return wanted ? machines.filter(m => m.serial_number?.trim().toLowerCase() === wanted) : [];
}
