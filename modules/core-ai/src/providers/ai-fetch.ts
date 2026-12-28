import { connectedServiceFetch } from "@cobblr/platform-contract/connected-service-fetch";
// EGRESS-FILE: vendor-fixed - called only with the provider API addresses written in its callers (anthropic.ts, openai.ts)
//
// The model call for an adapter that talks to a vendor's fixed address with
// plain fetch, holding the same deadlines the pinned door does (#9770). These
// adapters had none: node's fetch waits five minutes for headers and as long
// again for the body, and a call that died that way said "fetch failed", read
// as unreachable, so the router neither stepped to the next model nor cooled
// the stuck one down. Here a call that goes quiet is SLOW, by name, and every
// transport failure leaves as a ProviderError with its reason.

import type { AiCallDeadline } from "@cobblr/platform-contract";
import { AI_CALL_TIMEOUT_MS } from "@cobblr/platform-contract";
import { refuseOurOwnModelName } from "@cobblr/platform-contract/ai-models";
import { providerError, reasonFromTransportError, redactSecrets } from "@cobblr/platform-contract/provider-reason";

export interface AiResponse {
  ok: boolean;
  status: number;
  text(): Promise<string>;
  json(): Promise<unknown>;
}

export async function aiFetch(
  provider: string,
  url: string,
  init: {
    method?: string;
    headers?: Record<string, string>;
    deadline?: AiCallDeadline;
    /** Each chunk of a streamed body as it arrives. The first-byte bound is
     *  only held for a streamed call: an unstreamed one sends nothing until
     *  its whole answer is ready. */
    onChunk?: (text: string) => void;
    /** Credential values to blank out of any message. */
    secrets?: ReadonlyArray<unknown>;
  } & (
    | { body?: undefined }
    /** A request with a body names its model beside it, so no adapter can
     *  send one without it being checked. */
    | { body: string; model: string }
  ),
): Promise<AiResponse> {
  // Before anything leaves: a family's "latest" is our own name (#10072).
  if (init.body !== undefined) refuseOurOwnModelName(provider, init.model);
  const wholeMs = init.deadline?.wholeMs ?? AI_CALL_TIMEOUT_MS;
  const firstByteMs = init.onChunk && init.deadline?.firstByteMs && init.deadline.firstByteMs < wholeMs ? init.deadline.firstByteMs : undefined;
  const host = new URL(url).host;
  const abort = new AbortController();
  let gaveUp: Error | null = null;
  const giveUp = (ms: number, what: string) => {
    gaveUp = new Error(`the AI provider took the call and did not ${what} within ${Math.round(ms / 1000)}s (${host})`);
    gaveUp.name = "SlowAnswerError";
    abort.abort();
  };
  const whole = setTimeout(() => giveUp(wholeMs, "answer"), wholeMs);
  let firstByte = firstByteMs ? setTimeout(() => giveUp(firstByteMs, "start answering"), firstByteMs) : undefined;
  try {
    const res = await connectedServiceFetch(url, { method: init.method ?? "GET", headers: init.headers, body: init.body, signal: abort.signal });
    const decoder = new TextDecoder();
    let data = "";
    if (res.body) {
      const reader = res.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        clearTimeout(firstByte);
        firstByte = undefined;
        const piece = decoder.decode(value, { stream: true });
        data += piece;
        if (init.onChunk) {
          try {
            init.onChunk(piece);
          } catch {
            /* a broken listener must not break the response */
          }
        }
      }
      data += decoder.decode();
    }
    return { ok: res.ok, status: res.status, text: () => Promise.resolve(data), json: () => Promise.resolve(JSON.parse(data) as unknown) };
  } catch (err) {
    const cause = gaveUp ?? err;
    throw providerError(provider, reasonFromTransportError(cause), redactSecrets(`${provider}: ${(cause as Error)?.message ?? String(cause)}`, init.secrets ?? []));
  } finally {
    clearTimeout(whole);
    clearTimeout(firstByte);
  }
}
