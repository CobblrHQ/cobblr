import { platform } from "@cobblr/platform-contract";
import { readSchedule, readSend, scheduleStamp, setSend } from "../report-settings.js";
import { scheduleWords } from "../send-time.js";
import { theirView } from "./report-action-view.js";

export function registerScheduleViewAction(): void {
  platform().actions.registerPlanner("core-views.schedule-view", async (ctx) => {
    const found = await theirView(ctx);
    if ("error" in found) return found;
    const schedule = readSchedule(ctx.args ?? {});
    if (schedule && "error" in schedule) return schedule;
    return { title: schedule ? `Schedule your ${found.view.name} report` : `Stop your ${found.view.name} report`, lines: [schedule ? `Only you receive it ${scheduleWords(schedule)} (${schedule.time_zone}), through Scheduled reports notification channels.` : "Your schedule stops. Other people's schedules stay as they are."] };
  });
  platform().actions.registerHandler("core-views.schedule-view", async (ctx) => {
    const found = await theirView(ctx);
    if ("error" in found) return { ok: false, error: found.error };
    const schedule = readSchedule(ctx.args ?? {});
    if (schedule && "error" in schedule) return { ok: false, error: schedule.error };
    const before = await readSend(found.db, found.view.id, found.userId);
    const after = await setSend(found.db, found.view.id, found.userId, schedule && { ...schedule, off: ctx.args?.restore_off === true && typeof ctx.args?.expected === "string" }, typeof ctx.args?.expected === "string" ? ctx.args.expected : JSON.stringify(before));
    return {
      ok: true,
      summary: schedule && !after?.off ? `The ${found.view.name} report will be sent to you ${scheduleWords(schedule)} (${schedule.time_zone}).` : `The ${found.view.name} report is no longer sent to you.`,
      data: { view_id: found.view.id, expected: scheduleStamp(after), before: before && { every: before.every, on_day: before.on_day, hour: before.hour, time_zone: before.time_zone, restore_off: before.off } },
    };
  });
  // UNDO: puts the schedule back as it was, or stops one that was new
  platform().actions.registerUndo("core-views.schedule-view", (result) => {
    const r = result as { ok?: unknown; data?: { view_id?: string; before?: Record<string, unknown> | null; expected?: string } } | null;
    if (r?.ok !== true || !r.data?.view_id) return null;
    const before = r.data.before;
    return { action_id: "core-views:schedule-view", args: { view: r.data.view_id, expected: r.data.expected, ...(before ? { ...before, on_day: before.on_day ?? undefined } : { every: "off" }) } };
  });
}
