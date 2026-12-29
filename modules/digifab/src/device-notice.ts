import { platform } from "@cobblr/platform-contract";
import { timingWords, type DeviceNotice } from "./notice-timing.js";

type Dispatch = Parameters<ReturnType<typeof platform>["notifications"]["dispatch"]>[0];

export async function sendDeviceNotice(p: Dispatch & DeviceNotice & { timeZone?: string }): ReturnType<ReturnType<typeof platform>["notifications"]["dispatch"]> {
  const { timing, urgency, timeZone, ...notice } = p;
  const zone = timeZone ?? (timing.kind === "late" ? (await platform().orgs?.get(p.orgId).catch(() => null))?.time_zone || "UTC" : "UTC");
  const when = timingWords(timing, zone);
  const message = when && !notice.message.includes(when) ? notice.message + " · " + when : notice.message;
  const original = notice.payload;
  const payloadObject = original && typeof original === "object" ? original : null;
  const embed = payloadObject && "embed" in payloadObject ? payloadObject.embed : null;
  const payload = embed && typeof embed === "object" ? {
    ...(payloadObject ?? {}), embed: { ...embed, title: message.slice(0, 256),
      ...(when ? { description: when + ("description" in embed && typeof embed.description === "string" ? "\n" + embed.description : "") } : {}),
    },
  } : original;
  return platform().notifications.dispatch({
    ...notice,
    message,
    payload,
    observation: { kind: timing.kind, urgency },
    ...(urgency === "safety" ? { priority: "urgent" as const } : {}),
  });
}
