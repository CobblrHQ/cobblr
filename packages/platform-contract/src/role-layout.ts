import { ORG_ROLES } from "@cobblr/platform-contract/org-roles";
// What a workspace says about how one ROLE sees a field or a screen: its name,
// whether it is drawn, where, whether the form asks for it and what it starts
// with. Presentation only. Nothing here changes what the API, the assistant or
// another module reads, and no permission is ever decided by it.

export const STOCK_ROLES = ORG_ROLES;
export type StockRole = (typeof STOCK_ROLES)[number];

/** `all`, `stock:<role>` or `role:<custom role id>`. */
export type RoleKey = string;

export const ROLE_KEY_PATTERN = new RegExp(`^(all|stock:(${STOCK_ROLES.join("|")})|role:[0-9a-f-]{36})$`);

/** The name under which a whole screen (not a field on it) is renamed or hidden. */
export const SCREEN_NAME = "@screen";

export interface RoleLayout {
  label?: string;
  hidden?: boolean;
  order?: number;
  /** The form asks for it before saving. The server never refuses a write over it. */
  required?: boolean;
  /** What a new record's form starts with. */
  default_value?: string;
}

export interface RoleLayoutRow {
  role_key: RoleKey;
  entity_kind: string;
  name: string;
  layout: RoleLayout;
}

/** The layers that apply to a person, weakest first: everyone, then their stock
 *  role, then their custom roles in the order given (later wins). */
export function roleKeysFor(role: string, customRoleIds: readonly string[]): RoleKey[] {
  return ["all", `stock:${role}`, ...customRoleIds.map((id) => `role:${id}`)];
}

/** One merged layout per `kind name`, a property at a time. */
export function mergeRoleLayouts(rows: readonly RoleLayoutRow[], keys: readonly RoleKey[]): Map<string, RoleLayout> {
  const out = new Map<string, RoleLayout>();
  for (const key of keys) {
    for (const row of rows) {
      if (row.role_key !== key) continue;
      const at = `${row.entity_kind} ${row.name}`;
      out.set(at, { ...out.get(at), ...row.layout });
    }
  }
  return out;
}

/** A stored layout with a patch over it. `null` clears a property; the answer is
 *  empty when nothing is left to say. */
export function patchRoleLayout(before: RoleLayout, patch: { [K in keyof RoleLayout]?: RoleLayout[K] | null }): RoleLayout {
  const next: Record<string, unknown> = { ...before };
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    if (value === null || value === "") delete next[key];
    else next[key] = value;
  }
  return next as RoleLayout;
}
