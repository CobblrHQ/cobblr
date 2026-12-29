// The workspace's own settings (the orgs row) that a backup carries and a
// restore puts back: main currency, time zone, the switches, the dashboard.
// A restore used to leave all of them at a fresh workspace's defaults, so a EUR
// workspace read its un-currencied amounts as the default currency and one that
// turned AI off had it on again. Pure: a whitelist and a checker, no database.

type Kind = "string" | "boolean" | "object";

/** orgs columns that travel, and what each must be. Everything else on the row
 *  (name, slug, plan, database credentials, counters) belongs to the target. */
export const WORKSPACE_SETTINGS: Readonly<Record<string, { kind: Kind; json?: boolean }>> = {
  main_currency: { kind: "string" },
  time_zone: { kind: "string" },
  low_stock_alerts: { kind: "boolean" },
  warranty_reminders: { kind: "boolean" },
  members_may_lend: { kind: "boolean" },
  members_lend_asked: { kind: "boolean" },
  ai_disabled: { kind: "boolean" },
  tidy_enabled: { kind: "boolean" },
  portal_published_fields: { kind: "object", json: true },
  portal_config: { kind: "object", json: true },
  dashboard_layout: { kind: "object", json: true },
  app_mode: { kind: "object", json: true },
};

export const WORKSPACE_SETTING_COLUMNS = Object.keys(WORKSPACE_SETTINGS);

/** Of a manifest's `workspace` block, only known columns holding the right
 *  kind of value; anything else is dropped, never written. */
export function pickWorkspaceSettings(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, unknown> = {};
  for (const [col, spec] of Object.entries(WORKSPACE_SETTINGS)) {
    const v = (raw as Record<string, unknown>)[col];
    if (v === undefined) continue;
    if (v === null) {
      if (spec.kind === "object" || col === "time_zone") out[col] = null;
      continue;
    }
    if (spec.kind === "string" && typeof v === "string" && v.length > 0 && v.length <= 64) out[col] = v;
    else if (spec.kind === "boolean" && typeof v === "boolean") out[col] = v;
    else if (spec.kind === "object" && typeof v === "object" && !Array.isArray(v)) out[col] = v;
  }
  if ("portal_config" in out && !out.portal_published_fields) out.portal_published_fields = {};
  return out;
}
