import { createHmac } from "node:crypto";
import { env } from "../env.js";

/** One person's feed address: the workspace, the person, and a signature over both and the
 *  workspace's feed token. It is good only while that person is a member and the workspace's
 *  token has not been rotated, so someone removed stops receiving the workspace's dates. */
export function personalFeedToken(orgId: string, userId: string, feedToken: string): string {
  const sig = createHmac("sha256", env.JWT_SECRET).update(`calendar-feed:${orgId}:${userId}:${feedToken}`).digest("base64url");
  return `${orgId}.${userId}.${sig}`;
}

/** The org and person a personal feed token names, or null when it is not one. */
export function parsePersonalFeedToken(token: string): { orgId: string; userId: string; sig: string } | null {
  const m = /^([0-9a-f-]{36})\.([0-9a-f-]{36})\.([A-Za-z0-9_-]{43})$/.exec(token);
  return m ? { orgId: m[1]!, userId: m[2]!, sig: m[3]! } : null;
}
