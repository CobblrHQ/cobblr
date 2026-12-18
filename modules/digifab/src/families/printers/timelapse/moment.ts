// What the timelapse keeps about one camera picture of a print: the feed's Picture, reduced to what a
// timelapse frame records (time, layer, total layers, state, temperatures, light).
import type { Picture } from "../camera/camera-feed.js";

export interface PrinterMoment {
  /** Stable for one print on one printer, from start to end; the key a timelapse is kept under. */
  printKey: string | null;
  /** printing, paused, completed, failed, idle. */
  state: string;
  layer: number | null;
  totalLayers: number | null;
  bedC: number | null;
  nozzleC: number | null;
  light: boolean | null;
  title: string | null;
  /** The Cobblr job, when Cobblr started this print; null for a print started anywhere else. */
  jobId: string | null;
}

export interface PrinterPicture {
  orgId: string;
  connectionId: string;
  deviceId: string;
  at: Date;
  jpeg: Buffer;
  moment: PrinterMoment;
}

export function pictureOf(p: Picture): PrinterPicture {
  return {
    orgId: p.orgId,
    connectionId: p.connId,
    deviceId: p.deviceId,
    at: p.takenAt,
    jpeg: p.jpeg,
    moment: {
      printKey: p.printKey,
      state: p.print.state ?? "idle",
      layer: p.print.layer,
      totalLayers: p.print.totalLayers,
      bedC: p.print.bed,
      nozzleC: p.print.nozzle,
      light: p.print.light ?? null,
      title: p.print.name,
      jobId: p.cobblrJobId,
    },
  };
}
