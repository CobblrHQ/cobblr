// SSRF guard for AI providers that fetch a WORKSPACE-SUPPLIED URL
// (today: the ollama provider's `base_url`). Without it a tenant can
// point base_url at http://169.254.169.254/ (cloud metadata),
// loopback, or an internal LAN host and make the server fetch it —
// and ollama surfaces response bodies to the caller, so it's a READ
// SSRF, not blind. See docs/history/2026-05-25-security-audit.md §10.
//
// Two policies, picked by deployment via platform().ai.getEndpointPolicy():
//   - "lan"    (default, self-hosted): the Ollama endpoint is
//              legitimately on the LAN (default http://ollama:11434),
//              so RFC1918 is ALLOWED; only the genuinely dangerous
//              targets are blocked — loopback, link-local + cloud
//              metadata, 0.0.0.0, multicast, IPv6 ULA/link-local.
//   - "strict" (cloud): a tenant's "home" endpoint is reached over the
//              public internet, never the cloud's own network, so ALL
//              private + loopback + link-local + metadata + ULA are
//              blocked. The hosted overlay sets this at boot; open core
//              stays "lan" so a fresh self-host works unconfigured
//              (fail-safe by image, not by a forgettable env).

// EGRESS-FILE: pinned-door - this is the pinning request for AI provider endpoints: it resolves once, checks, and connects to the checked address
import { lookup as dnsLookup } from "node:dns/promises";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP, type LookupFunction } from "node:net";
import { AI_CALL_TIMEOUT_MS, AI_FIRST_BYTE_TIMEOUT_MS, type AiEndpointPolicy } from "@cobblr/platform-contract";
// The deadlines are the platform's, set for every provider (aiCallDeadlineFor).
export { AI_CALL_TIMEOUT_MS, AI_FIRST_BYTE_TIMEOUT_MS };

export function isAllowedAiScheme(url: string): boolean {
  try {
    const p = new URL(url).protocol;
    return p === "http:" || p === "https:";
  } catch {
    return false;
  }
}

// The dangerous/private split is the ONE canonical rule in the contract, so
// this module's copy cannot drift (it had already lost sync in other files).
// This file keeps the PINNED fetch below; only the predicate moves out.
import { isDangerousIp, isPrivateIp } from "@cobblr/platform-contract/private-ip";
import { isOwnAddress } from "@cobblr/platform-contract/address-reach";
import { providerError } from "@cobblr/platform-contract/provider-reason";
export { isDangerousIp, isPrivateIp };

function blocked(policy: AiEndpointPolicy, ip: string): boolean {
  return policy === "strict" ? isPrivateIp(ip) : isDangerousIp(ip);
}

/** A refused localhost. On a self-hosted box the person meant their own server,
 *  so the refusal carries a reason that says which address to use (#10076). */
function ownAddress(policy: AiEndpointPolicy, message: string): Error {
  return policy === "lan" ? providerError("the AI endpoint", "own_address", message) : new Error(message);
}

/** Throws if `url` is not a safe AI endpoint under `policy`; otherwise RETURNS
 *  the validated IP to pin the connection to. RESOLVES DNS and checks EVERY
 *  resolved address, so a hostname that resolves to a blocked IP is caught — not
 *  just literal-IP base_urls. The caller MUST connect to the returned IP via
 *  `pinnedFetch` (not plain `fetch`, which would re-resolve the hostname and
 *  reopen the DNS-rebinding TOCTOU window). `pinnedFetch` also refuses redirects
 *  (an allowed host can 302 to an internal address). */
export async function assertSafeAiEndpoint(url: string, policy: AiEndpointPolicy): Promise<string> {
  if (!isAllowedAiScheme(url)) {
    throw new Error(`refused: AI endpoint must be an http(s) URL (got ${url})`);
  }
  const host = new URL(url).hostname.replace(/^\[|\]$/g, "");
  const lowerHost = host.toLowerCase();
  if (lowerHost === "localhost" || lowerHost === "ip6-localhost" || lowerHost.endsWith(".localhost")) {
    throw ownAddress(policy, "refused: loopback host is not allowed for an AI endpoint");
  }
  if (isIP(host)) {
    if (blocked(policy, host)) {
      const why = `refused: AI endpoint ${host} is a blocked address (${policy} policy)`;
      throw isOwnAddress(url) ? ownAddress(policy, why) : new Error(why);
    }
    return host; // a literal IP is its own pin
  }
  const records = await dnsLookup(host, { all: true });
  if (records.length === 0) throw new Error(`refused: AI endpoint host ${host} has no DNS records`);
  for (const r of records) {
    if (blocked(policy, r.address)) {
      throw new Error(
        `refused: AI endpoint ${host} resolves to a blocked address ${r.address} (${policy} policy)`,
      );
    }
  }
  const pin = records[0]?.address;
  if (!pin) throw new Error(`refused: AI endpoint host ${host} has no DNS records`);
  return pin; // pin the connection to the first validated address
}

export interface PinnedResponse {
  ok: boolean;
  status: number;
  text(): Promise<string>;
  json(): Promise<unknown>;
}

/**
 * A `fetch`-like request that PINS the TCP connection to `pinnedIp` — the
 * address `assertSafeAiEndpoint` already validated. The OS never re-resolves the
 * hostname, so the DNS-rebinding TOCTOU window is closed; TLS SNI + cert
 * validation still use the URL hostname (servername), so https endpoints keep
 * working. Does NOT follow redirects — a 3xx comes back as a non-ok response
 * (the caller treats it as an error), so an allowed host can't 302 inward.
 */

export function pinnedFetch(
  url: string,
  pinnedIp: string,
  init: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
    timeoutMs?: number;
    /** Called with each chunk as it arrives, for a streaming response. The
     *  whole body is still accumulated and returned, so a caller can stream
     *  AND parse the finished thing. */
    onChunk?: (text: string) => void;
    /** Give up, as slow, when no byte of the body has come by then. Only
     *  meaningful for a streamed response: an unstreamed one sends its body
     *  when the whole answer is ready. */
    firstByteMs?: number;
  } = {},
): Promise<PinnedResponse> {
  const requestFn = new URL(url).protocol === "https:" ? httpsRequest : httpRequest;
  // Override DNS resolution for this socket → connect ONLY to the validated IP.
  // Handle both callback shapes: `all:true` wants an address array, else the
  // (address, family) tuple. family 0 (shouldn't happen for a real IP) → 4.
  const family = isIP(pinnedIp) || 4;
  const lookup: LookupFunction = (_host, opts, cb) => {
    if (opts.all) cb(null, [{ address: pinnedIp, family }]);
    else cb(null, pinnedIp, family);
  };
  const timeoutMs = init.timeoutMs ?? AI_CALL_TIMEOUT_MS;
  return new Promise<PinnedResponse>((resolve, reject) => {
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(firstByteTimer);
      fn();
    };
    const req = requestFn(
      url,
      { method: init.method ?? "GET", headers: init.headers, lookup },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => {
          clearTimeout(firstByteTimer);
          chunks.push(c);
          if (init.onChunk) {
            try {
              init.onChunk(c.toString("utf8"));
            } catch {
              /* a broken listener must not break the response */
            }
          }
        });
        res.on("error", (e) => finish(() => reject(e)));
        res.on("end", () => {
          const data = Buffer.concat(chunks).toString("utf8");
          const status = res.statusCode ?? 0;
          finish(() =>
            resolve({
              ok: status >= 200 && status < 300,
              status,
              text: () => Promise.resolve(data),
              json: () => Promise.resolve(JSON.parse(data) as unknown),
            }),
          );
        });
      },
    );
    // The whole call, not just the connect: a provider that accepts the socket
    // and then goes quiet is the case that hangs, and a connect timeout would
    // not see it. destroy() makes the pending 'error' fire, which `finish`
    // swallows since we have already rejected with the clearer reason.
    // Named so reasonFromTransportError reads it, never "check the connection"
    // (walk #9477). A provider that took the connection and then said nothing
    // is SLOW: it was reached, and the next model may well answer (#9761). One
    // that never took the connection could not be reached.
    let connected = false;
    req.on("socket", (sock) => {
      if (sock.connecting) sock.once("connect", () => (connected = true));
      else connected = true;
    });
    const giveUp = (ms: number, what: string) => {
      finish(() => {
        const host = new URL(url).host;
        const secs = Math.round(ms / 1000);
        const timedOut = connected
          ? new Error(`the AI provider took the call and did not ${what} within ${secs}s (${host})`)
          : new Error(`the AI provider did not answer within ${secs}s (${host})`);
        timedOut.name = connected ? "SlowAnswerError" : "TimeoutError";
        reject(timedOut);
      });
      req.destroy();
    };
    const timer = setTimeout(() => giveUp(timeoutMs, "answer"), timeoutMs);
    const firstByteTimer = init.firstByteMs && init.firstByteMs < timeoutMs ? setTimeout(() => giveUp(init.firstByteMs!, "start answering"), init.firstByteMs) : undefined;
    req.on("error", (e) => finish(() => reject(e)));
    if (init.body) req.write(init.body);
    req.end();
  });
}
