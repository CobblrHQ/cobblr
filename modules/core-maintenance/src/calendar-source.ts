// Calendar source: scheduled, not-yet-done maintenance entries become
// all-day events on the workspace calendar (car oil change, filter swap,
// registration renewal). Registered at boot; the kernel calls it for the
// requested window. core-maintenance never imports core-calendar — it just
// contributes through the platform seam.

import { Kysely, sql } from "kysely";
import { platform } from "@cobblr/platform-contract";
import { reconcileSchedules, serviceTimeZone } from "./schedules-store.js";
import { reminderAt, serviceDay, type Reminder } from "./schedule.js";
import type { CoreMaintenanceDB } from "./db.js";
import type { CalendarEvent } from "@cobblr/platform-contract";
import { addressWhere } from "@cobblr/platform-contract/address";
import { dayStoredAt } from "@cobblr/platform-contract/day";
import { reminderEventOf } from "./reminder-event.js";

interface DueRow {
  id: string;
  name: string;
  scheduled_at: string;
  entity_module: string;
  entity_type: string;
  entity_id: string;
  remind: Reminder | null;
  nag_stopped_at: Date | null;
  nag_snoozed_until: Date | null;
  schedule_id: string | null;
  address: unknown;
}

export function registerMaintenanceCalendarSource(): void {
  platform().calendar.registerSource("maintenance", async (orgId, fromISO, toISO) => {
    let tdb: Kysely<unknown>;
    try {
      tdb = (await platform().tenants.getDb(orgId)) as Kysely<unknown>;
    } catch {
      return [];
    }
    try {
      await reconcileSchedules(tdb as Kysely<CoreMaintenanceDB>, orgId);
      const zone = await serviceTimeZone(orgId);
      const compiled = sql<DueRow>`
        select e.id, e.name, e.scheduled_at, e.entity_module, e.entity_type, e.entity_id, e.schedule_id, s.remind, e.nag_stopped_at, e.nag_snoozed_until, e.address
        from core_maintenance_entries e
        left join core_maintenance_schedules s on s.id = e.schedule_id
        where e.scheduled_at is not null
          and e.performed_at is null
          and e.scheduled_at >= (${fromISO}::date - interval '1 day')
        order by e.scheduled_at asc
      `.compile(tdb);
      const { rows } = (await tdb.executeQuery(compiled)) as { rows: DueRow[] };
      return rows.flatMap<CalendarEvent>((r) => {
        const dueAt = serviceDay(new Date(r.scheduled_at), zone);
        const due = dayStoredAt(dueAt, zone)!;
        const reminder = dayStoredAt(reminderAt(dueAt, r.remind), zone)!;
        const event: CalendarEvent = {
        publication: { kind: "core-maintenance:calendar", field: "scheduled_at", locationFields: ["address"] },
        id: `maintenance:${r.id}`,
        title: r.name + (r.nag_stopped_at ? " (reminders off)" : r.nag_snoozed_until && new Date(r.nag_snoozed_until) > new Date() ? " (reminders snoozed)" : ""),
        date: due,
        allDay: true,
        source: "maintenance",
        category: "maintenance",
        entityModule: r.entity_module,
        entityType: r.entity_type,
        entityId: r.entity_id,
        // Where the visit happens: the feed's LOCATION and the calendar's Where.
        ...addressWhere(r.address),
      };
        return [ ...(due >= fromISO && due <= toISO ? [event] : []), ...(r.schedule_id && reminder >= fromISO && reminder <= toISO && reminder !== due ? [reminderEventOf(event, r.id, r.name, reminder)] : []) ];
      });
    } catch (err) {
      const msg = (err as Error).message;
      if (msg.includes("does not exist")) return [];
      throw err;
    }
  }, { module: "core-maintenance", publication: { kind: "core-maintenance:calendar", fields: ["scheduled_at", "address"] } });
}
