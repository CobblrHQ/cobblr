import { connectedServiceFetch } from "@cobblr/platform-contract/connected-service-fetch";
// Shared HTTP helpers for outbound-webhook channels (Discord, Slack,
// generic webhook, Twilio SMS). All of them POST JSON or form data,
// all need an aggressive timeout, all need to return false on
// failure rather than throw (so the dispatcher can fan out cleanly
// to other channels even when one is down).

import { guardedFetch } from "../egress.js";
import { devMode } from "../dev-mode.js";

/** The send every webhook-style channel uses: the workspace's egress guard, so a
 *  person's URL is resolved once, checked and pinned, and a redirect is checked
 *  on its own hop. The one escape is the dev/test one the integrations connector
 *  honors too (COBBLR_WEBHOOK_ALLOW_INTERNAL, ignored in production), so the
 *  test suite's loopback fixture can be the receiver. */
export function notifyFetch(orgId: string, url: string, init: RequestInit): Promise<Response> {
  if (process.env.COBBLR_WEBHOOK_ALLOW_INTERNAL === "1" && devMode()) {
    // EGRESS: operator-configured - the dev/test escape the deployment's environment sets; never honored in production
    return connectedServiceFetch(url, init);
  }
  return connectedServiceFetch(url, init, (address, options) => guardedFetch(orgId, address, options));
}

const DEFAULT_TIMEOUT_MS = 5000;

export interface PostOptions {
  /** The workspace the notice belongs to. The URL is a person's own setting,
   *  so the send goes through the workspace's egress policy: each hop is
   *  resolved, checked and pinned, and a redirect is checked on its own. */
  orgId: string;
  url: string;
  body: unknown;
  headers?: Record<string, string>;
  /** Wall-clock cap. Anything bigger than this means the receiver is
   *  dead or rate-limiting; the notification will get logged as
   *  un-delivered and won't appear in `delivered_via`. */
  timeoutMs?: number;
  /** If true, body is sent as application/x-www-form-urlencoded
   *  (Twilio SMS wants this); otherwise JSON. */
  formEncoded?: boolean;
  /** When the receiver is a known webhook (Discord, Slack), the
   *  channel name is helpful in the log line. */
  channelName?: string;
  onResponse?: (response: Response) => Promise<void>;
}

/** POST and discard the response body (we don't need it; we just
 *  want delivery confirmation via HTTP 2xx). Returns true on a 2xx,
 *  false on any other status or network error. */
export async function postJson(opts: PostOptions): Promise<boolean> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  try {
    let body: string;
    const headers: Record<string, string> = {
      "User-Agent": "cobblr-notifications/1",
      ...(opts.headers ?? {}),
    };
    if (opts.formEncoded) {
      // body is a Record<string, string-ish>
      const form = new URLSearchParams();
      for (const [k, v] of Object.entries(opts.body as Record<string, unknown>)) {
        if (v !== undefined && v !== null) form.set(k, String(v));
      }
      body = form.toString();
      headers["Content-Type"] = "application/x-www-form-urlencoded";
    } else {
      body = JSON.stringify(opts.body);
      headers["Content-Type"] = "application/json";
    }
    const res = await notifyFetch(opts.orgId, opts.url, {
      method: "POST",
      headers,
      body,
      signal: controller.signal,
    });
    if (!res.ok) {
      console.warn(
        `[notify${opts.channelName ? `:${opts.channelName}` : ""}] connected service → ${res.status}`,
      );
      return false;
    }
    if (opts.onResponse) await opts.onResponse(res);
    return true;
  } catch (err) {
    const e = err as Error;
    const msg = e.name === "AbortError" ? "timed out" : "Check this connection in Connections.";
    console.warn(
      `[notify${opts.channelName ? `:${opts.channelName}` : ""}] connected service → ${msg}`,
    );
    return false;
  } finally {
    clearTimeout(timer);
  }
}
