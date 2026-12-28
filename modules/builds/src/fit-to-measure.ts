// A bench or gauge out of calibration records no inspection. Maintenance keeps
// the calibrations; this only asks, and fails closed when it cannot be told.

import { ActionRefusal, platform, type ActionInvokeContext } from "@cobblr/platform-contract";
import { normaliseActionResult } from "@cobblr/platform-contract/action-result";

interface Fit {
  stopped?: Array<{ title: string | null; sentence: string | null }>;
}

export async function refuseUnfit(ctx: ActionInvokeContext, records: Array<{ kind: string; id: string }>): Promise<void> {
  if (!records.length) return;
  const out = normaliseActionResult(await platform().actions.invoke("core-maintenance:fit-for-use", { ...ctx, entity: undefined, args: { records } }), "core-maintenance:fit-for-use") as { ok: boolean; code?: string; error?: unknown; data?: Fit };
  // A workspace without Maintenance keeps no calibrations to be out of.
  if (!out.ok && out.code === "module_not_enabled") return;
  if (!out.ok || !out.data?.stopped) throw new ActionRefusal("Could not check whether the inspection bench is in calibration. Try again.");
  const [stop] = out.data.stopped;
  if (stop) throw new ActionRefusal(`${stop.title ?? "That bench"} can't be used to inspect. ${stop.sentence ?? ""}`.trim());
}
