import { VIEWER_PAGES } from "@cobblr/platform-contract/viewer-pages";
import { bindAppSource, type AppSourceListing } from "@cobblr/platform-contract/app-sources";

export interface ViewerVisibility { viewer_money: boolean; viewer_personal: boolean }
export const VIEWER_REFUSAL = { code: "viewer_read_only", message: "A viewer sees the shop and cannot change anything." };
export const READ_METHODS: ReadonlySet<string> = new Set(["GET", "HEAD", "OPTIONS"]);

export function viewerMayRequest(method: string, path: string, query: Record<string, unknown>, visibility: ViewerVisibility): boolean {
  if (!READ_METHODS.has(method.toUpperCase())) return false;
  try { path = decodeURIComponent(path); } catch { return false; }
  if (/\.(csv|pdf|zip)$|\/export(?:\/|$)|\/download(?:\/|$)/i.test(path)) return false;
  if (Object.keys(query).some(key => !["limit", "offset", "cursor", "page", "instance", "instance_name"].includes(key))) return false;
  if (visibility.viewer_personal && /^\/(people|members)(?:\/[0-9a-f-]{36})?$/.test(path)) return true;
  if (visibility.viewer_money && /^\/modules\/(sales|purchases)\/(orders|vendors)(?:\/[0-9a-f-]{36})?$/.test(path)) return true;
  if (/^\/entities\/(?:inventory:part|builds:build|projects:task|projects:project)(?:\/[^/]+)?$/.test(path)) return true;
  if (/^\/modules\/(?:inventory\/(?:parts|stock)|builds\/(?:builds|planned)|projects\/(?:tasks|projects)|core-apps\/apps)(?:\/[^/]+)?$/.test(path)) return true;
  if (["/modules/builds/material-outlook", "/modules/builds/schedule", "/modules/digifab/fleet", "/modules/core-apps/sources"].includes(path)) return true;
  return ["/currency", "/me/capabilities", "/app-sources", "/modules", "/instances", "/entity-kinds"].includes(path);
}

export function viewerMayReadSource(source: AppSourceListing | undefined, options: Record<string, string | number | boolean> = {}): boolean {
  if (!source?.enabled || !VIEWER_SOURCES.has(source.source)) return false;
  if (!["farm", "material-outlook", "history", "activity", "attention"].includes(source.block?.renderer ?? "")) return false;
  const bound = bindAppSource(source, options);
  return bound.ok && viewerMayRequest("GET", bound.path, Object.fromEntries(new URLSearchParams(bound.query)), { viewer_money: false, viewer_personal: false });
}

const VIEWER_SOURCES = new Set(VIEWER_PAGES.flatMap(page => page.source ? [page.source] : []));
const readableBlock = (value: unknown): boolean => !!value && typeof value === "object" && "type" in value && value.type === "source" && "source" in value && typeof value.source === "string" && VIEWER_SOURCES.has(value.source);

const SAFE = new Set(`theme viewer_money viewer_personal build output components operations lanes connections devices summary klass live remaining_min active_job eta_sec linked_machine out_of_contact last_contact bed_state resource_label projected_start projected_finish total_minutes late_count progress ok error currency items item data id kind entity_kind entity_type name title label display_name_plural description_label qty quantity available on_hand remaining unit status state priority due_date created_at updated_at build_id build_name output_part_id part_id source_kind source_id issue deliveries_known late runs_out_on first_job job_id job_name day incoming undated_jobs order_id count complete limit offset cursor next_cursor has_more enabled source module module_name instance_name is_default route method returns query block renderer type pages blocks options fields columns column width children min_width max_width path slug version displayName display_name plural icon actions all caps grants role member left work_access can_assign can_clock can_sign_in`.split(" "));
const CONTAINERS = new Set("theme build output components operations lanes connections devices summary live active_job linked_machine out_of_contact items item data pages blocks options fields columns children incoming first_job undated_jobs query".split(" "));
const MONEY = new Set("total price cost unit_price unit_cost total_cost shipping_cost line_amount currency paid paid_at total_price subtotal tax total_revenue total_spend net_total refunded refund_due owed kept".split(" "));
const PERSONAL = new Set("email phone address shipping_address line1 line2 street city region postal_code country customer_name customer_id user_id account_name display_name assigned_to built_by logged_by".split(" "));

export function viewerProjection(value: unknown, visibility: ViewerVisibility, depth = 0, context = ""): unknown {
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map(v => viewerProjection(v, visibility, depth + 1, context));
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).filter(([key]) => !(context === "devices" && key === "id")).filter(([key]) =>
    (SAFE.has(key) && !PERSONAL.has(key)) || (visibility.viewer_money && MONEY.has(key)) || (visibility.viewer_personal && PERSONAL.has(key)))
    .filter(([key, v]) => !CONTAINERS.has(key) || (v !== null && typeof v === "object"))
    .map(([key, v]) => {
      if (key === "error") return [key, depth === 0 && v && typeof v === "object" && "message" in v ? { message: String(v.message) } : null];
      if (key === "summary") return [key, v && typeof v === "object" ? Object.fromEntries(Object.entries(v).filter(([field, count]) =>
        ["devices", "printing", "idle", "offline", "error", "paused", "complete", "unknown", "connections", "connections_down", "needs_attention", "sign_in_expired", "unlinked_devices"].includes(field) && typeof count === "number" && Number.isFinite(count))) : null];
      if (key === "theme") return [key, v && typeof v === "object" ? Object.fromEntries(Object.entries(v).filter(([token, value]) => {
        if (["bg", "surface", "text", "muted", "accent", "accent_text", "border"].includes(token)) return typeof value === "string" && /^#[0-9a-f]{6}$/i.test(value);
        if (token === "radius") return typeof value === "number" && value >= 0 && value <= 48;
        return token === "font" && ["sans", "serif", "mono", "rounded", "slab"].includes(String(value));
      })) : null];
      if (key === "blocks") return [key, Array.isArray(v) ? v.filter(readableBlock).map(block => viewerProjection(block, visibility, depth + 1, key)) : []];
      if (key === "pages") return [key, Array.isArray(v) ? v.filter(page => page && typeof page === "object" && "blocks" in page && Array.isArray(page.blocks) && page.blocks.some(readableBlock)).map(page => viewerProjection(page, visibility, depth + 1, key)) : []];
      if (key === "options") return [key, {}];
      const nested = CONTAINERS.has(key) && Array.isArray(v) ? v.filter(item => item && typeof item === "object") : v;
      return [key, viewerProjection(nested, visibility, depth + 1, key)];
    }));
}
