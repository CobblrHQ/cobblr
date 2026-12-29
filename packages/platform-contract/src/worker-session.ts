import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

let key = randomBytes(32);

export function configureWorkerSessions(signingSecret: string): void {
  key = createHmac("sha256", signingSecret).update("cobblr.worker-session.v1").digest();
}

export function workerSession(orgId: string, userId: string | null, workerId: string): string {
  const body = Buffer.from(JSON.stringify({ orgId, userId, workerId, until: Date.now() + 8 * 60 * 60_000 })).toString("base64url");
  return body + "." + createHmac("sha256", key).update(body).digest("base64url");
}

export function workerSessionMatches(token: unknown, orgId: string, userId: string | null, workerId: string): boolean {
  if (typeof token !== "string" || token.length > 2048) return false;
  const [body, signature] = token.split(".");
  if (!body || !signature) return false;
  const expected = createHmac("sha256", key).update(body).digest();
  const got = Buffer.from(signature, "base64url");
  if (got.length !== expected.length || !timingSafeEqual(got, expected)) return false;
  try {
    const p = JSON.parse(Buffer.from(body, "base64url").toString()) as { orgId: string; userId: string | null; workerId: string; until: number };
    return p.orgId === orgId && p.userId === userId && p.workerId === workerId && p.until > Date.now();
  } catch { return false; }
}
