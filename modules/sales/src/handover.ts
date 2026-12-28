import { sql } from "kysely";

// Read the live row so two saves closing an order preserve its first handover.
export const handoverWhenClosing = sql<Date | null>`case when status <> 'closed' then coalesce(shipped_at, now()) else shipped_at end`;
