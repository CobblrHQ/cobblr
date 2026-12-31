// Pairing a wall screen to one app, the way the tablet and an owner do it
// (platform/app-screens.ts): the tablet asks, the owner approves the code it
// shows, the tablet's poll claims its token.
import { BASE, http, org, type TestSession } from "./helpers.js";

export interface AppScreenAsk {
  request_id: string;
  poll_key: string;
  code: string;
}

export async function askToShowAnApp(slug: string, app: string): Promise<AppScreenAsk> {
  const r = await fetch(`${BASE}/api/v1/app-screen/requests`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ slug, app }) });
  if (r.status !== 201) throw new Error(`screen request: ${r.status} ${await r.text()}`);
  return (await r.json()) as AppScreenAsk;
}

export async function pollScreen(ask: AppScreenAsk): Promise<{ status: string; token?: string; app_slug?: string; name?: string }> {
  const r = await fetch(`${BASE}/api/v1/app-screen/requests/${ask.request_id}?key=${encodeURIComponent(ask.poll_key)}`);
  if (!r.ok) throw new Error(`screen poll: ${r.status} ${await r.text()}`);
  return (await r.json()) as { status: string; token?: string };
}

/** A screen showing `app`, approved by the owner `s`. */
export async function pairedScreen(s: TestSession, app: string, name: string): Promise<{ id: string; token: string }> {
  const ask = await askToShowAnApp(s.slug, app);
  await http(s, org(s, "/app-screens/approve"), { method: "POST", body: { code: ask.code, name }, expectStatus: 200 });
  const claimed = await pollScreen(ask);
  if (claimed.status !== "approved" || !claimed.token) throw new Error(`screen not approved: ${JSON.stringify(claimed)}`);
  const list = await http<{ items: Array<{ id: string; name: string }> }>(s, org(s, "/app-screens"));
  const row = list.items.find((i) => i.name === name);
  if (!row) throw new Error("the approved screen is not in the list");
  return { id: row.id, token: claimed.token };
}

/** The status `token` gets at a path of the workspace `slug`. */
export async function statusFor(token: string, slug: string, path: string, init: { method?: string; body?: unknown } = {}): Promise<number> {
  const r = await fetch(`${BASE}/api/v1/orgs/${slug}${path}`, {
    method: init.method ?? "GET",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  });
  await r.arrayBuffer();
  return r.status;
}
