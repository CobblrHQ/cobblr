export function mayCheckNumbers(role: string, session: { app_scope?: string | null; share_view?: unknown; token_scopes?: string[] | null }): boolean {
  return ["owner", "admin"].includes(role) && !session.app_scope && !session.share_view && !session.token_scopes?.length;
}
