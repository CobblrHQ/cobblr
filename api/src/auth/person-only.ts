// Account actions are for a person's own sign-in. Nothing standing in for a
// person (an API token, an app, a grant, an assistant, or the server acting on
// somebody's behalf) makes, ends or changes a sign-in, a credential or the
// account. requireAuth asks here for every write, so a route added tomorrow is
// covered without saying so:
//   - outside a workspace every write is a person's, except the short reviewed
//     list below;
//   - inside one, the routes that make or answer a credential are listed.

export interface Principal {
  auth_method: "session" | "api_token";
  app_scope?: string | null;
  share_view?: unknown;
  ai_door?: unknown;
  /** A session the server made for itself, not one somebody signed in to. */
  on_behalf?: boolean;
}

export function isOwnSignIn(p: Principal, assistant?: unknown): boolean {
  return p.auth_method === "session" && !p.app_scope && !p.share_view && !p.ai_door && !p.on_behalf && !assistant;
}

/** Roles only a person hands out. */
export function isElevatedRole(role: string): boolean {
  // role-gate: exact — who is in a workspace, and as what, is governance; an
  // editor does not inherit it by rank.
  return role === "owner" || role === "admin";
}

export const ACCOUNT_ACTION_REFUSAL = "Account actions are for a person's own sign-in. Sign in to do this.";

const SAFE = new Set(["GET", "HEAD", "OPTIONS"]);
type Rule = readonly [method: string, path: RegExp];

/** Writes outside a workspace that are not account actions: reading state of
 *  one's notifications, display order, links between workspaces one owns,
 *  feedback. Paths are under /api/v1, lower case, no trailing slash. */
export const OUTSIDE_A_WORKSPACE_NOT_ACCOUNT_ACTIONS: readonly Rule[] = [
  ["POST", /^\/me\/notifications\/[^/]+\/(read|unread)$/],
  ["POST", /^\/me\/notifications\/(clear-read|read-all|stream-ticket)$/],
  ["DELETE", /^\/me\/notifications\/[^/]+$/],
  ["PATCH", /^\/me\/(default-workspace|workspaces\/order)$/],
  ["PUT", /^\/me\/communication-prefs$/],
  ["POST", /^\/me\/tips\/[^/]+\/(shown|dismissed)$/],
  ["POST", /^\/me\/links(\/[^/]+\/(accept|revoke))?$/],
  ["PATCH", /^\/me\/links\/[^/]+$/],
  // A release published to the update feed, by an operator or their CI.
  ["POST", /^\/desktop\/publish$/],
  ["POST", /^\/feedback(\/[^/]+\/reply)?$/],
  // A read-only view ending or renewing itself, with its own session.
  ["POST", /^\/share-view\/(end|renew)$/],
  // The triage queue, which a feedback:triage token works.
  ["POST", /^\/super-admin\/feedback\/(batch-resolve|[^/]+\/announce)$/],
  ["PATCH", /^\/super-admin\/feedback\/[^/]+$/],
];

/** Inside a workspace, the writes that make or answer a sign-in credential. */
export const PERSONS_OWN_IN_A_WORKSPACE: readonly Rule[] = [
  ["POST", /^\/orgs\/[^/]+\/backup\/(destinations(\/[^/]+\/run)?|restore-new)$/],
  ["PATCH", /^\/orgs\/[^/]+\/backup\/destinations\/[^/]+$/],
  ["DELETE", /^\/orgs\/[^/]+\/backup\/destinations\/[^/]+$/],
  ["POST", /^\/orgs\/[^/]+\/(modules|instances)\/core-ai\/providers(\/test-credentials)?$/],
  ["PATCH", /^\/orgs\/[^/]+\/(modules|instances)\/core-ai\/providers\/[^/]+$/],
  ["DELETE", /^\/orgs\/[^/]+\/(modules|instances)\/core-ai\/providers\/[^/]+$/],
  ["POST", /^\/orgs\/[^/]+\/admin\/users(\/regen-password|\/pair-code(\/revoke)?)?$/],
  ["POST", /^\/orgs\/[^/]+\/station-devices\/(approve|qr\/[^/]+)$/],
  ["DELETE", /^\/orgs\/[^/]+\/station-devices\/(qr\/[^/]+|[0-9a-f-]{36})$/],
  ["PUT", /^\/orgs\/[^/]+\/station-devices\/my-pin$/],
  ["POST", /^\/orgs\/[^/]+\/app-screens\/(lookup|approve)$/],
  ["PUT", /^\/orgs\/[^/]+\/app-screens\/[0-9a-f-]{36}\/permissions$/],
  ["DELETE", /^\/orgs\/[^/]+\/app-screens\/[0-9a-f-]{36}$/],
  // What a paired screen may set off at a machine (#10292).
  ["PUT", /^\/orgs\/[^/]+\/station-devices\/[0-9a-f-]{36}\/room$/],
  ["POST", /^\/orgs\/[^/]+\/(modules\/digifab\/)?edge\/(server-bridge|pairing-codes)$/],
  ["POST", /^\/orgs\/[^/]+\/members\/invites\/[^/]+\/link$/],
  ["POST", /^\/orgs\/[^/]+\/share-links\/[^/]+\/view-as$/],
  ["POST", /^\/orgs\/[^/]+\/(modules|instances)\/[^/]+\/apps\/[^/]+\/token$/],
];

export function isAccountAction(method: string, originalUrl: string): boolean {
  const m = method.toUpperCase();
  if (SAFE.has(m)) return false;
  // Routing ignores case and a trailing slash, so the rules do too.
  const path = (originalUrl.split("?")[0] ?? "").toLowerCase().replace(/\/{2,}/g, "/").replace(/\/+$/, "").replace(/^\/api\/v1(?=\/)/, "");
  const matches = (rules: readonly Rule[]) => rules.some(([rm, re]) => rm === m && re.test(path));
  if (path === "/orgs" || path.startsWith("/orgs/")) return matches(PERSONS_OWN_IN_A_WORKSPACE);
  return !matches(OUTSIDE_A_WORKSPACE_NOT_ACCOUNT_ACTIONS);
}
