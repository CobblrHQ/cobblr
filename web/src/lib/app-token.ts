// The token an app reads with lasts half an hour (#10294): a wall app that was given one at the start stopped
// answering before lunch. It is made again when it is about to run out, and once more when the server refuses it.
export interface AppToken {
  /** One request with a token that is good now; refused with 401, once more with a fresh one. */
  call(send: (token: string) => Promise<Response>): Promise<Response>;
  get(): Promise<string>;
}

const DEFAULT_SEC = 30 * 60;
/** Made again this long before it runs out. */
const SPARE_MS = 2 * 60_000;

export function keepAppToken(mint: () => Promise<{ token: string; expires_in?: number }>, now: () => number = Date.now): AppToken {
  let held: { token: string; until: number } | null = null;
  let minting: Promise<string> | null = null;
  const fresh = (): Promise<string> =>
    (minting ??= mint()
      .then((r) => {
        held = { token: r.token, until: now() + (r.expires_in ?? DEFAULT_SEC) * 1000 };
        return r.token;
      })
      .finally(() => { minting = null; }));
  const get = async (): Promise<string> => {
    if (held && now() < held.until - SPARE_MS) return held.token;
    try {
      return await fresh();
    } catch (e) {
      // Still good for a moment: the next request asks again.
      if (held && now() < held.until) return held.token;
      throw e;
    }
  };
  return {
    get,
    async call(send) {
      const token = await get();
      const res = await send(token);
      if (res.status !== 401) return res;
      // Refused before its time (the server's keys changed): one fresh one, unless another request just made it.
      if (held?.token === token) held = null;
      return send(await get());
    },
  };
}
