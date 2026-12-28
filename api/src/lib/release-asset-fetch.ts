// EGRESS-FILE: operator-configured - the release host is configured by the operator; its handoff is public and pinned
import { sameConnectedService } from "@cobblr/platform-contract/connected-service-fetch";
import { pinnedRedirectingFetch } from "@cobblr/platform-net";
import { validateFetchTarget } from "../sandbox/ssrf.js";

const REDIRECTS = new Set([301, 302, 303, 307, 308]);
class ReleaseRefused extends Error {}
const refusal = (): Error => new ReleaseRefused("The release download changed address unexpectedly. Check the release repository configuration.");

/** A release host keeps its credentials for redirects of its own (a renamed
 *  repository), then may hand off once to a public HTTPS download that gets none. */
export async function releaseAssetFetch(address: string, init: Pick<RequestInit, "headers" | "signal"> = {}): Promise<Response> {
  try {
    const first = new URL(address);
    if (!/^https?:$/.test(first.protocol) || first.username || first.password) throw refusal();
    let current = first;
    let next: URL | null = null;
    for (let hop = 0; !next; hop++) {
      const response = await globalThis.fetch(current.href, { headers: init.headers, signal: init.signal, redirect: "manual", credentials: "omit", referrerPolicy: "no-referrer" });
      if (response.status < 300 || response.status >= 400) return response;
      await response.body?.cancel().catch(() => undefined);
      const location = response.headers.get("location");
      if (!REDIRECTS.has(response.status) || !location || !URL.canParse(location, current.href)) throw refusal();
      const to = new URL(location, current);
      if (sameConnectedService(current, to)) {
        if (hop >= 5) throw refusal();
        current = to;
      } else if (to.protocol !== "https:" || to.username || to.password || to.hostname === current.hostname) throw refusal();
      else next = to;
    }
    const { response: download } = await pinnedRedirectingFetch({
      url: next.href,
      headers: { accept: "application/octet-stream" },
      ...(init.signal ? { signal: init.signal } : {}),
      stopAtRedirect: true,
      validate: async (url) => {
        const target = await validateFetchTarget(url.href, [url.hostname]);
        if ("error" in target || !target.pin) throw refusal();
        return target.pin;
      },
    });
    if (download.status >= 300 && download.status < 400) {
      await download.body?.cancel().catch(() => undefined);
      throw refusal();
    }
    return download as unknown as Response;
  } catch (error) {
    if (error instanceof ReleaseRefused) throw error;
    if (init.signal?.aborted) throw new Error("The release download was cancelled or did not answer in time.");
    // The signed address stays out of the message.
    throw new Error("The release download could not be reached. Try again, or check the release repository configuration.");
  }
}
