// EGRESS-FILE: guarded-elsewhere - the supplied transport retains its address policy and enforces service boundaries on internal redirects
import { isAddressRefused } from "@cobblr/platform-contract/address-refused";

export type ServiceTransport = (url: string, init: RequestInit) => Promise<Response>;

export const CONNECTION_NOT_SENT_CODES: ReadonlySet<string> = new Set([
  "ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "ENETUNREACH", "EHOSTUNREACH", "UND_ERR_CONNECT_TIMEOUT",
  "ERR_TLS_CERT_ALTNAME_INVALID", "DEPTH_ZERO_SELF_SIGNED_CERT", "SELF_SIGNED_CERT_IN_CHAIN", "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY", "CERT_HAS_EXPIRED", "CERT_NOT_YET_VALID", "ERR_SSL_WRONG_VERSION_NUMBER",
]);

export class ConnectedServiceError extends Error {
  readonly reason: "address" | "transport";
  constructor(message: string, options?: ErrorOptions, reason: "address" | "transport" = "address") {
    super(message, options);
    this.name = "ConnectedServiceError";
    this.reason = reason;
  }
}

/** By name and reason: the api and a module may each hold their own copy of this file. */
export function isServiceSilent(error: unknown): boolean {
  return error instanceof Error && (error as { reason?: unknown }).reason === "transport"
    && (error.name === "ConnectedServiceError" || error.name === "TimeoutError");
}

/** What a failed call says to code that sorts failures by their words. A call
 *  through connectedServiceFetch carries a person's sentence and at most a safe
 *  code, so its kind is spelled out here in the words node itself uses. */
export function failureText(error: unknown): string {
  if (!(error instanceof Error)) return String(error ?? "");
  const cause = error.cause as { code?: unknown; message?: unknown } | null | undefined;
  const kind = !isServiceSilent(error) ? "" : error.name === "TimeoutError" ? "timed out" : "fetch failed";
  return [error.message, kind, cause?.code, cause?.message].filter((part) => typeof part === "string" && part).join(" ");
}

export function connectedServiceRedirectError(address: string | URL): ConnectedServiceError {
  const host = new URL(address).host;
  return new ConnectedServiceError(`The service answered from another address. Correct the address on the connection for ${host} in Connections. If the service moved to HTTPS, use its https:// address.`);
}

export function sameConnectedService(first: URL, next: URL): boolean {
  if (next.username || next.password) return false;
  return next.origin === first.origin || (first.protocol === "http:" && next.protocol === "https:"
    && first.hostname === next.hostname);
}

/** Transports return redirects unfollowed or enforce a stricter origin boundary themselves. */
export async function connectedServiceFetch(
  input: string | URL | Request,
  init: RequestInit = {},
  transport: ServiceTransport = (url, options) => globalThis.fetch(url, options),
): Promise<Response> {
  try {
    if (input instanceof Request) {
      init = { method: input.method, headers: input.headers, signal: input.signal,
        ...(input.body ? { body: await input.arrayBuffer() } : {}), ...init };
      input = input.url;
    }
    const first = new URL(input);
    if (!/^https?:$/.test(first.protocol) || first.username || first.password) {
      throw new ConnectedServiceError("Check the address on this service connection. Use a web address without a password in it.");
    }
    let current = first;
    let method = (init.method ?? "GET").toUpperCase();
    let body = init.body;
    let headers = init.headers;
    for (let hop = 0; ; hop++) {
      const response = await transport(current.href, { ...init, method, body, headers, redirect: "manual" });
      const location = response.headers?.get("location");
      if (![301, 302, 303, 307, 308].includes(response.status) || !location) return response;
      let next: URL;
      try { next = new URL(location, current); }
      catch {
        await response.body?.cancel().catch(() => undefined);
        throw new ConnectedServiceError("The service answered with an unreadable address. Check this connection in Connections.");
      }
      if (!sameConnectedService(current, next) || !sameConnectedService(first, next)) {
        await response.body?.cancel().catch(() => undefined);
        throw connectedServiceRedirectError(first);
      }
      if (init.redirect === "manual") return response;
      await response.body?.cancel().catch(() => undefined);
      if (hop >= 5) throw new ConnectedServiceError("The service answered with too many redirects. Correct its address in Connections.");
      if (init.redirect === "error") throw new ConnectedServiceError("The service answered with a redirect. Check its address in Connections.");
      if (response.status === 303 && method !== "HEAD" || [301, 302].includes(response.status) && method === "POST") {
        method = "GET";
        body = undefined;
        const remaining = new Headers(headers);
        remaining.delete("content-type");
        remaining.delete("content-length");
        headers = Object.fromEntries(remaining.entries());
      }
      current = next;
    }
  } catch (error) {
    if (error instanceof ConnectedServiceError || isAddressRefused(error)) throw error;
    if (init.signal?.aborted) {
      const timeout = new ConnectedServiceError("The connected service did not answer in time. Check this connection in Connections.", undefined, "transport");
      timeout.name = "TimeoutError";
      throw timeout;
    }
    const code = (error as { cause?: { code?: unknown } })?.cause?.code;
    const knownCode = typeof code === "string" && CONNECTION_NOT_SENT_CODES.has(code);
    throw new ConnectedServiceError("The connected service could not be reached. Check this connection in Connections.", knownCode ? { cause: { code } } : undefined, "transport");
  }
}

export function redactConnectionReply(text: string, address: string, headers: RequestInit["headers"] = {}, secrets: readonly string[] = []): string {
  const hidden = new Set([address, ...secrets]);
  const url = new URL(address);
  for (const [key, value] of url.searchParams) if (/key|token|secret|password|auth|signature|credential/i.test(key)) hidden.add(value);
  if (/\/webhooks?\//i.test(url.pathname)) hidden.add(url.pathname.split("/").pop() ?? "");
  new Headers(headers).forEach((value, key) => {
    if (["accept", "user-agent", "content-type", "content-length"].includes(key)) return;
    hidden.add(value);
    if (/^(?:Bearer|Token|Bot|Basic) /i.test(value)) hidden.add(value.slice(value.indexOf(" ") + 1));
    if (/^Basic /i.test(value)) {
      try {
        const decoded = atob(value.slice(6));
        hidden.add(decoded);
        hidden.add(decoded.slice(decoded.indexOf(":") + 1));
      } catch {}
    }
    if (key === "cookie") for (const part of value.split(";")) hidden.add(part.slice(part.indexOf("=") + 1).trim());
  });
  let result = text;
  for (const value of [...hidden].filter(Boolean).sort((a, b) => b.length - a.length)) {
    for (const form of new Set([value, encodeURIComponent(value)])) result = result.split(form).join("[hidden]");
  }
  return result;
}
