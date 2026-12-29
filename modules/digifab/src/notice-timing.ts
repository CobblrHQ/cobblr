export type NoticeTiming = {
  kind: "live" | "late";
  after: Date | null;
  by: Date;
};

/** A report bounds a difference; it does not date the event itself. */
export function noticeTiming(live: boolean, after: Date | null, by: Date): NoticeTiming {
  return { kind: live ? "live" : "late", after: after && after <= by ? after : null, by };
}

export function timingWords(timing: NoticeTiming, timeZone: string): string {
  if (timing.kind === "live") return "";
  let zone = timeZone;
  try { new Intl.DateTimeFormat("en-GB", { timeZone: zone }); } catch { zone = "UTC"; }
  const format = new Intl.DateTimeFormat("en-GB", {
    timeZone: zone, month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", timeZoneName: "short",
  });
  return timing.after
    ? `some time between ${format.format(timing.after)} and ${format.format(timing.by)} (noticed late)`
    : `before ${format.format(timing.by)} (noticed late; the earlier time is unknown)`;
}

export type DeviceNotice = {
  timing: NoticeTiming;
  urgency: "ordinary" | "safety";
};

export function mayGather(notice: DeviceNotice): boolean {
  return notice.urgency === "ordinary" && notice.timing.kind === "late";
}

export class ObservationWatch {
  private readonly heard = new Map<string, Date>();

  observe(key: string, lastKnownAt: Date | null, by: Date, maxGapMs: number, remember = true): NoticeTiming {
    const previous = this.heard.get(key);
    if (remember) this.heard.set(key, by);
    for (const [id, at] of this.heard) if (by.getTime() - at.getTime() > maxGapMs) this.heard.delete(id);
    return noticeTiming(!!previous && by >= previous && by.getTime() - previous.getTime() <= maxGapMs, previous ?? lastKnownAt, by);
  }
}
