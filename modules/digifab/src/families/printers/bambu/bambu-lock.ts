// Which Bambu firmware still takes a print start over the cloud. Bambu's
// Authorization Control refuses third-party print initiation from a firmware
// release on; before it, the cloud broker obeys a start. The threshold is per
// model, in ONE table. Only the P1 series is confirmed (01.08); a model with no
// row, a printer whose firmware is unknown, and any firmware at or after the
// threshold stay blocked.

/** The first firmware that carries the lock, by model (normalised: upper case,
 *  no spaces). Add a row only for a threshold that has been confirmed on a
 *  printer; the A1 and X1 lines arrived with the same release train but their
 *  versions are not confirmed, so they are not here and stay blocked. */
export const CLOUD_START_LOCKED_FROM: Readonly<Record<string, string>> = {
  P1P: "01.08.00.00",
  P1S: "01.08.00.00",
};

export const CONTROL_BLOCKED =
  "Starting a print over the Bambu cloud isn't allowed — Bambu's Authorization Control " +
  "blocks third-party print initiation. Add LAN access (Developer Mode + edge-bridge) to send jobs.";

export function normaliseModel(model: unknown): string {
  return String(model ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");
}

/** The numeric parts of a firmware version ("01.07.00.00" → [1,7,0,0]), or null. */
export function parseFirmware(v: unknown): number[] | null {
  const m = /^\d+(\.\d+){1,3}$/.exec(String(v ?? "").trim());
  return m ? String(v).trim().split(".").map(Number) : null;
}

/** <0, 0 or >0 as `a` is before, equal to or after `b`. */
export function compareFirmware(a: number[], b: number[]): number {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const d = (a[i] ?? 0) - (b[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

/** The firmware a printer reports in its get_version answer: the `ota` module's
 *  version is the printer's firmware. Null when the answer carries none. */
export function firmwareFromVersionReport(info: unknown): string | null {
  const modules = (info as { module?: unknown } | null)?.module;
  if (!Array.isArray(modules)) return null;
  const ota = modules.find((m) => (m as { name?: unknown } | null)?.name === "ota") as { sw_ver?: unknown } | undefined;
  const v = typeof ota?.sw_ver === "string" ? ota.sw_ver.trim() : "";
  return parseFirmware(v) ? v : null;
}

export type StartGate = { allowed: true; firmware: string } | { allowed: false; why: "model-unconfirmed" | "firmware-unknown" | "firmware-locked"; message: string };

/** May this printer be sent a start over the cloud? Only when its model has a
 *  confirmed threshold AND it reports a firmware before it. Pure. */
export function cloudStartGate(model: unknown, firmware: unknown): StartGate {
  const threshold = CLOUD_START_LOCKED_FROM[normaliseModel(model)];
  if (!threshold) return { allowed: false, why: "model-unconfirmed", message: CONTROL_BLOCKED };
  const have = parseFirmware(firmware);
  if (!have) return { allowed: false, why: "firmware-unknown", message: `${CONTROL_BLOCKED} (This printer has not reported its firmware, so Cobblr cannot tell whether it is before the lock.)` };
  if (compareFirmware(have, parseFirmware(threshold)!) >= 0) {
    return { allowed: false, why: "firmware-locked", message: `${CONTROL_BLOCKED} (This printer runs ${String(firmware).trim()}; the lock starts at ${threshold}.)` };
  }
  return { allowed: true, firmware: String(firmware).trim() };
}
