// The one way a test changes a password on the way to a session. It throws unless
// the api answered 200, with what it answered: a helper of its own went on with the
// old token after a refusal, and the test failed later on "must_reset_password" (#10175).
import { BASE } from "./helpers.js";

export async function changePassword(init: RequestInit): Promise<Response> {
  const r = await fetch(`${BASE}/api/v1/me/password`, init);
  if (r.status !== 200) throw new Error(`POST /me/password answered ${r.status}: ${await r.text()}`);
  return r;
}
