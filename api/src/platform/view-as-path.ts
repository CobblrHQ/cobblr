// What a view-as read may ask for. Only the viewed workspace's own routes
// resolve the viewed person; a route keyed on the session alone (the account,
// its API tokens, the list of workspaces) would answer for the operator who is
// looking, and be read as the person's.

/** A sentence saying the path is not available while viewing as, or null when it is. */
export function viewAsPathRefusal(path: string, slug: string): string | null {
  const bare = path.replace(/^\/api\/v1/, "").split("?")[0]!;
  if (bare.startsWith(`/orgs/${slug}/`) && !bare.includes("..")) return null;
  return `not available while viewing as: ${bare} would answer for the operator, not the person. Read a workspace route, /orgs/${slug}/...`;
}
