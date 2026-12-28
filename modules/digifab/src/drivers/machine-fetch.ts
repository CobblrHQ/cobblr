import { connectedServiceFetch } from "@cobblr/platform-contract/connected-service-fetch";
import { pinnedRedirectingFetch } from "@cobblr/platform-net";
import { resolveSafeMachineTarget } from "./ssrf.js";
import { requestSignal } from "./timeouts.js";

export async function machineFetch(url: string, init: RequestInit = {}): Promise<Response> {
  return connectedServiceFetch(url, { ...init, signal: init.signal ?? requestSignal() }, async (at, options) => {
    const target = await resolveSafeMachineTarget(new URL(at));
    if (!target) {
      // EGRESS: workspace-lan-device - resolveSafeMachineTarget allows unresolved local names only for self-hosted deployments; the shared helper owns redirects
      return fetch(at, { ...options, redirect: "manual", signal: options.signal ?? requestSignal() });
    }
    const { response, dispatcher } = await pinnedRedirectingFetch({
      url: at,
      method: options.method,
      headers: Object.fromEntries(new Headers(options.headers).entries()),
      ...(options.body != null ? { body: options.body as never } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
      stopAtRedirect: true,
      validate: async () => target,
    });
    if ([301, 302, 303, 307, 308].includes(response.status) && response.headers.has("location")) {
      await response.body?.cancel().catch(() => undefined);
      await dispatcher?.close().catch(() => undefined);
    }
    return response as unknown as Response;
  });
}
