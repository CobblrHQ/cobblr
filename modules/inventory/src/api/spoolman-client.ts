import { connectedServiceFetch } from "@cobblr/platform-contract/connected-service-fetch";
// The one way Cobblr talks to a Spoolman server. Every read and write goes
// through spoolmanRequest, so another way of carrying the call (a bridge for a
// hosted Cobblr) has one place to plug into. It goes through the workspace's
// egress guard, with a time limit and a size limit.
import { platform } from "@cobblr/platform-contract";

export const SPOOLMAN_TIMEOUT_MS = 10_000;
export const SPOOLMAN_MAX_BYTES = 5 * 1024 * 1024;

/** The address as a URL, or a plain refusal. Where it may point is the
 *  workspace's egress policy (platform().egress.guardedFetch): Spoolman is a
 *  self-hosted LAN service by design, so a self-hosted instance reaches its own
 *  LAN and the hosted one does not. */
export function assertSafeUrl(raw: string): URL {
  try {
    return new URL(raw);
  } catch {
    throw new Error("not a web address");
  }
}

async function readBounded(res: Response): Promise<string> {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > SPOOLMAN_MAX_BYTES) {
      await reader.cancel().catch(() => {});
      throw new Error("Spoolman's answer is too large");
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export async function spoolmanRequest(
  orgId: string,
  conn: { base_url: string; apiKey: string | null },
  path: string,
  init?: { method: "PATCH"; body: unknown },
): Promise<{ ok: boolean; status: number; text: string }> {
  const base = assertSafeUrl(conn.base_url);
  const url = `${base.origin}${base.pathname.replace(/\/$/, "")}/api/v1${path}`;
  const headers: Record<string, string> = {};
  if (conn.apiKey) headers["Authorization"] = `Bearer ${conn.apiKey}`;
  if (init) headers["content-type"] = "application/json";
  const res = await connectedServiceFetch(url, {
    ...(init ? { method: init.method, body: JSON.stringify(init.body) } : {}),
    headers,
    signal: AbortSignal.timeout(SPOOLMAN_TIMEOUT_MS),
  }, (url, options) => platform().egress.guardedFetch(orgId, url, options));
  return { ok: res.ok, status: res.status, text: await readBounded(res) };
}
