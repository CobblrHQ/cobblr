import { arrivedEverywhere } from "@cobblr/platform-contract/day";

export interface MaterialDemand {
  job_id: string;
  job_name: string;
  day: string | null;
  part_id: string;
  quantity: number;
  reserved?: number;
}

export interface MaterialDelivery {
  order_id: string;
  part_id: string;
  day: string | null;
  quantity: number;
}

export function materialOutlook(
  demands: readonly MaterialDemand[],
  deliveries: readonly MaterialDelivery[],
  onHand: ReadonlyMap<string, number>,
  today = arrivedEverywhere(new Date()),
) {
  const byPart = new Map<string, MaterialDemand[]>();
  const deliveriesByPart = new Map<string, MaterialDelivery[]>();
  for (const demand of demands) {
    if (!byPart.has(demand.part_id)) byPart.set(demand.part_id, []);
    byPart.get(demand.part_id)!.push(demand);
  }
  for (const delivery of deliveries) {
    if (!deliveriesByPart.has(delivery.part_id)) deliveriesByPart.set(delivery.part_id, []);
    deliveriesByPart.get(delivery.part_id)!.push(delivery);
  }
  const ids = [...byPart.keys()].sort();
  return ids.map(part_id => {
    const jobs = byPart.get(part_id)!;
    const incoming = (deliveriesByPart.get(part_id) ?? []).filter(d => Number.isFinite(d.quantity) && d.quantity > 0).map(d => ({ ...d, late: d.day !== null && d.day < today }));
    const dated = jobs.filter(d => d.day !== null).sort((a, b) => a.day!.localeCompare(b.day!) || a.job_id.localeCompare(b.job_id));
    const arrivals = incoming.filter(d => d.day !== null && !d.late).sort((a, b) => a.day!.localeCompare(b.day!));
    let available = onHand.get(part_id) ?? 0;
    let next = 0;
    let first: MaterialDemand | null = null;
    for (const job of dated) {
      while (next < arrivals.length && arrivals[next]!.day! <= job.day!) available += arrivals[next++]!.quantity;
      available += job.reserved ?? 0;
      available -= job.quantity;
      if (Math.abs(available) <= Number.EPSILON * Math.max(1, job.quantity, onHand.get(part_id) ?? 0)) available = 0;
      if (available < 0 && !first) first = job;
    }
    return { part_id, on_hand: onHand.get(part_id) ?? 0, runs_out_on: first?.day ?? null,
      first_job: first ? { id: first.job_id, name: first.job_name } : null,
      incoming, undated_jobs: jobs.filter(d => d.day === null && d.job_id !== ""), remaining: available };
  });
}
