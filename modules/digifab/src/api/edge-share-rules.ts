// Who may redeem a machine share link, decided apart from the route so the rule is tested alone.

export interface ShareForRedeem {
  revoked_at: Date | null;
  expires_at: Date | null;
  grantee_orgs: { org: string }[] | null;
}

/** "again" when this workspace already holds the share; otherwise a refusal code
 *  or null when it may redeem. A link belongs to the first workspace that redeems it. */
export function redemptionVerdict(share: ShareForRedeem, orgId: string, now = Date.now()): "revoked" | "expired" | "taken" | "again" | null {
  if (share.revoked_at) return "revoked";
  if (share.expires_at && new Date(share.expires_at).getTime() < now) return "expired";
  const redeemers = share.grantee_orgs ?? [];
  if (redeemers.some((g) => g.org === orgId)) return "again";
  if (redeemers.length > 0) return "taken";
  return null;
}
