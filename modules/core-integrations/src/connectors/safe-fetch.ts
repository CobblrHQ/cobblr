import { ConnectedServiceError, connectedServiceFetch } from "@cobblr/platform-contract/connected-service-fetch";
import { pinnedRedirectingFetch } from "@cobblr/platform-net";
import { resolveSafeOutboundTarget } from "./ssrf.js";

export async function safeFetch(url: string, init: RequestInit, timeoutMs = 10_000): Promise<Response> {
  return connectedServiceFetch(url, { ...init, signal: init.signal ?? AbortSignal.timeout(timeoutMs) }, async (at, options) => {
    const { response, dispatcher } = await pinnedRedirectingFetch({
      url: at,
      method: options.method,
      headers: Object.fromEntries(new Headers(options.headers).entries()),
      ...(options.body != null ? { body: options.body as never } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
      stopAtRedirect: true,
      // The refusal is Cobblr's own sentence (a private address, a blocked port): the person fixing the connection reads it.
      validate: async (u) => resolveSafeOutboundTarget(u.toString()).catch((err: Error) => { throw new ConnectedServiceError(err.message); }),
    });
    if ([301, 302, 303, 307, 308].includes(response.status) && response.headers.has("location")) {
      await response.body?.cancel().catch(() => undefined);
      await dispatcher?.close().catch(() => undefined);
    }
    return response as unknown as Response;
  });
}
