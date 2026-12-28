// The role this person holds in each workspace they have open, so a request
// can be judged before it is sent (#5190).
//
// A guest is answered only what the guest allow-list names
// (@cobblr/platform-contract/guest-reads), and the server refuses the rest
// with 403. The shell used to ask anyway: the currency, the bundles, the AI
// status, Cobb's models, on every page a guest opened. So a guest's read that
// no entry could answer is refused here, the same way the server would, and
// never leaves the page.
//
// It lives here, not in the web app, because a module's own pages talk to the
// API through their own clients (an inventory page asking what is going off
// soon): those go through workspaceFetch below, and one role registry answers
// for the shell and every module alike (#5598).
//
// The role is recorded while the active workspace is worked out (in render,
// not an effect): a page's queries start before its parents' effects run, and
// a query that started before the role was known would still be sent.
import { withViewKey } from "./view-key";
import { guestMayAsk, type PortalShares } from "@cobblr/platform-contract/guest-reads";
import { roleSatisfies } from "@cobblr/platform-contract/org-roles";
import { approvalDedupeKey, type BlockedAction } from "@cobblr/platform-contract/blocked-action";
import { awaitBlockedAction, carriesOnItself, raiseBlockedAction, refusedRequestFor } from "./blocked-action";
import { primedRead } from "./primed-reads";
import { sharedRead } from "./shared-reads";
import { networkFailureMessage } from "./network-failure";
import { EDITED_FROM_HEADER, PAGE_HEADER, encodeEditedFrom } from "@cobblr/platform-contract/edited-from";
import { browserOffline, keepWaitingWrite, keptEditedFrom, landedWrite, madeByAMutation, madeByAPerson, sendingFailed, sendingWaits, withWaitingWrites } from "./waiting-writes";
import { KEPT_OFFLINE, KEPT_SENTENCE, KEPT_SIGNED_OUT_SENTENCE } from "./network-failure";
import { beginWrite, outcomeOf } from "./write-identity";
import { noteSavedEdit } from "./saved-edit-undo";

const roles = new Map<string, string>();
const shared = new Map<string, PortalShares>();
const readOnlySupport = new Set<string>();

/** `shares`: what the portal shares, sent with a guest's membership. An older
 *  server sends none, and then the server alone judges a read of a share.
 *  `readOnlySupport`: this tab is an operator's View as of the workspace, not
 *  switched to editing, which the server refuses every write. */
export function rememberRole(slug: string, role: string, shares?: PortalShares | null, opts?: { readOnlySupport?: boolean }): void {
  roles.set(slug, role);
  if (shares) shared.set(slug, shares);
  else shared.delete(slug);
  if (opts?.readOnlySupport) readOnlySupport.add(slug);
  else readOnlySupport.delete(slug);
}

export function roleIn(slug: string): string | null {
  return roles.get(slug) ?? null;
}

/** Is this a read the server would refuse because the person is a guest?
 *  `path` is "/orgs/<slug>/...", as the web's own client spells it. */
export function refusedForGuest(method: string, path: string): boolean {
  if (method.toUpperCase() !== "GET") return false;
  const slug = /^\/orgs\/([^/?#]+)/.exec(path)?.[1];
  if (!slug || roleIn(decodeURIComponent(slug)) !== "guest") return false;
  return !guestMayAsk(path, shared.get(decodeURIComponent(slug)));
}

/** For a write the page makes on its own, not one a person pressed (a scanned
 *  label asking its shelf to light up, a live stream's ticket): would it be
 *  made at all? A guest changes nothing but what the portal lets them, a
 *  viewer changes nothing (#10241), and a read-only View as nothing at all, so the page does not send it: the stream
 *  ticket asked, was refused and asked again for the life of the tab (#9129).
 *  A write a person asked for still goes, so the server's refusal can offer to
 *  ask for more. */
export function makesBackgroundWrites(slug: string): boolean {
  const role = roleIn(slug);
  return (role === null || roleSatisfies(role, ["member"])) && !readOnlySupport.has(slug);
}

/** Is this a write the server would refuse because the tab is a read-only
 *  View as of the workspace? The same rule as the server's
 *  (supportSessionRefuses, api/src/middleware/tenant.ts): anything but a read
 *  to "/orgs/<slug>/...". Refused here, it never leaves the page, so nothing
 *  the page sends on its own can be refused and sent again for the life of
 *  the tab the way the record stream's ticket was (#9129). */
export function refusedForSupportSession(method: string, path: string): boolean {
  if (SUPPORT_READS.has(method.toUpperCase())) return false;
  const slug = /^\/orgs\/([^/?#]+)/.exec(path)?.[1];
  return !!slug && readOnlySupport.has(decodeURIComponent(slug));
}
const SUPPORT_READS = new Set(["GET", "HEAD", "OPTIONS"]);

/** For a query's `enabled`: may the person in this workspace read this path? */
export function mayRead(path: string): boolean {
  return !refusedForGuest("GET", path);
}

/** The server's sentence for the same refusal (api/src/middleware/tenant.ts). */
export const GUEST_NOT_SHARED = "A guest sees what this workspace shares in its portal, and this is not part of it.";

/** The server's answer to a write in a read-only View as (api/src/middleware/tenant.ts). */
export const SUPPORT_READ_ONLY = "This is a read-only support session. Enable editing to make changes.";

/** `fetch`, for a module page talking to its workspace: a guest's read the
 *  server would refuse is answered here with the server's own 403, so it never
 *  leaves the page and the client's usual error path handles it. Anything else,
 *  and any address outside /api/v1/orgs, goes out as fetch would send it.
 *
 *  A write the server refuses with a remedy (`error.blocked`: an app that is
 *  off, a permission to ask for) raises the one blocked-action sheet, with the
 *  refused request kept so the sheet can finish it, exactly as the web's own
 *  client does. Without this a module page met the remedy as a sentence and a
 *  Close button: Sales' Make told an owner Builds was off and offered nothing
 *  (#5865). A switch the person holds (an app that is off, for its owner)
 *  holds the call until they choose: turned on, the request runs again and
 *  ITS answer is what the page gets, so a second refusal is shown the way the
 *  first would have been (#5890); closed, the page gets the refusal. */
export async function workspaceFetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  // A page's request says so (#9448), the module pages' door as the app's does.
  if (!(input instanceof Request)) {
    const marked = new Headers(init?.headers);
    marked.set(PAGE_HEADER, "1");
    init = { ...init, headers: marked };
  }
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  // Set before the write is looked at below: one made in somebody's view is
  // never kept on the device to be sent later as the operator.
  const viewed = input instanceof Request ? null : withViewKey(init?.headers, url, typeof location === "undefined" ? "http://localhost" : location.origin);
  if (viewed) init = { ...init, headers: viewed };
  const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
  const byAPerson = madeByAPerson(method);
  const byAMutation = madeByAMutation();
  const path = url.replace(/^[a-z]+:\/\/[^/]+/i, "").replace(/^\/api\/v1(?=\/orgs\/)/, "");
  if (refusedForGuest(method, path)) {
    return new Response(JSON.stringify({ error: { code: "guest_not_shared", message: GUEST_NOT_SHARED } }), { status: 403, headers: { "content-type": "application/json" } });
  }
  if (refusedForSupportSession(method, path)) {
    return new Response(JSON.stringify({ error: { code: "impersonation_read_only", message: SUPPORT_READ_ONLY } }), { status: 403, headers: { "content-type": "application/json" } });
  }
  // The dashboard's snapshot may already hold this read (primed-reads.ts).
  if (path.startsWith("/orgs/")) {
    const primed = await primedRead(method, path);
    if (primed) return new Response(JSON.stringify(primed.body), { status: primed.status, headers: { "content-type": "application/json" } });
  }
  const authorization = new Headers(init?.headers).get("authorization");
  // A write the browser could not send offline waits on this device, and a
  // read shows the edits still waiting over its answer (waiting-writes.ts, #7863).
  const keeps = path.startsWith("/orgs/") && !(input instanceof Request) && !new Headers(init?.headers).has("x-impersonation");
  let applied: string | null = null;
  const editedFrom = new Headers(init?.headers).get(EDITED_FROM_HEADER);
  for (;;) {
    let res: Response;
    // A person's write is kept on the device as it leaves, under its key, and
    // forgotten when it lands: a reload before its answer sends it again as
    // the same write instead of losing it (#8638).
    let sentKey: string | null = null;
    const keepAsSent = keeps && byAPerson && method !== "GET"
      ? (key: string) => { if (keepWaitingWrite(method, path, init?.body, authorization, editedFrom, { key, orphan: !byAMutation, sending: true })) sentKey = key; }
      : undefined;
    try {
      res = await sendOnce(input, init, method, path, keepAsSent);
    } catch (e) {
      // Offline, it waits; a form's write (no mutation sends it again) is sent
      // by the store when the connection returns, and the form is told so (#8637).
      const kept = sentKey !== null && browserOffline() && sendingWaits(sentKey);
      if (sentKey !== null && !kept) sendingFailed(sentKey);
      if (kept && !byAMutation) throw Object.assign(new Error(KEPT_SENTENCE, { cause: e }), { code: KEPT_OFFLINE });
      if (!path.startsWith("/orgs/") || (e && typeof e === "object" && "name" in e && e.name === "AbortError")) throw e;
      throw new Error(networkFailureMessage(), { cause: e });
    }
    // Signed out (the sign-in ended while the page was open): the write is not
    // answered, so it stays kept for this person and goes once they sign in
    // again, as the same write under its key. Every other answer lands it (#4115).
    if (sentKey !== null && res.status === 401 && sendingWaits(sentKey)) {
      throw Object.assign(new Error(KEPT_SIGNED_OUT_SENTENCE), { code: KEPT_OFFLINE, status: 401 });
    }
    if (keeps && method !== "GET") landedWrite(method, path, authorization, sentKey ?? undefined);
    // A page's save of a record's fields is offered back (saved-edit-undo.ts).
    if (keeps && res.ok) noteSavedEdit(method, path, init?.headers, init?.body, res.status);
    if (keeps && method === "GET" && res.ok) res = await overWaitingWrites(res, path, authorization);
    if (res.status < 400 || res.status >= 500 || !path.startsWith("/orgs/")) return res;
    const sent = typeof init?.body === "string" ? parseBody(init.body) : undefined;
    const refused = refusedRequestFor(method, path, sent);
    if (!refused) return res;
    const body = (await res.clone().json().catch(() => null)) as { error?: { blocked?: BlockedAction } } | null;
    const blocked = body?.error?.blocked;
    if (!blocked || !Array.isArray(blocked.remedies)) return res;
    // A body fetch cannot send twice (a stream, a Request) is replayed by the sheet instead.
    const again = carriesOnItself(blocked, method, path, sent) && !(input instanceof Request) && (init?.body == null || typeof init.body === "string");
    const key = approvalDedupeKey(blocked.remedies);
    if (!again || key === applied) {
      raiseBlockedAction({ blocked, refused, subject: null });
      return res;
    }
    if ((await awaitBlockedAction({ blocked, refused, subject: null })) !== "applied") return res;
    applied = key;
  }
}

/** One write carries its identity (write-identity.ts, #7923): sent again
 *  while its outcome is unknown, it is the same write, and the server
 *  answers it as it answered the first. */
async function sendOnce(input: string | URL | Request, init: RequestInit | undefined, method: string, path: string, keepAsSent?: (key: string) => void): Promise<Response> {
  const body = typeof init?.body === "string" ? init.body : init?.body == null ? null : undefined;
  const write = path.startsWith("/orgs/") && body !== undefined && !(input instanceof Request) ? beginWrite(method, path, body) : null;
  if (!write) return send(input, init, method);
  const headers = new Headers(init?.headers);
  // A kept write sent again by a later page brings the key it was first sent with.
  if (!headers.has("Idempotency-Key")) headers.set("Idempotency-Key", write.key);
  keepAsSent?.(headers.get("Idempotency-Key")!);
  // Sent past the person's own earlier edits of this record still kept (#9365).
  const opened = keepAsSent && headers.has(EDITED_FROM_HEADER) ? keptEditedFrom(headers.get("Idempotency-Key")!) : undefined;
  if (opened) headers.set(EDITED_FROM_HEADER, encodeEditedFrom(opened));
  try {
    const res = await send(input, { ...init, headers }, method);
    write.settle(outcomeOf(res.status, res.headers.get("retry-after")));
    return res;
  } catch (e) {
    write.settle("unknown");
    throw e;
  }
}

/** A GET already on its way, asked the same way, is answered by that one
 *  request, and any other method drops what is on its way (shared-reads.ts,
 *  #6613). A read that can be cut short, or is a Request of its own, goes
 *  out as it was asked. */
function send(input: string | URL | Request, init: RequestInit | undefined, method: string): Promise<Response> {
  const own = input instanceof Request || !!init?.signal || init?.body != null;
  if (own && method === "GET") return fetch(input, init);
  const headers = [...new Headers(init?.headers).entries()].map(([k, v]) => `${k}=${v}`).join("&");
  return sharedRead(method, `${headers} ${String(input)}`, () => fetch(input, init));
}

async function overWaitingWrites(res: Response, path: string, authorization: string | null): Promise<Response> {
  if (!(res.headers.get("content-type") ?? "").includes("application/json")) return res;
  const answer: unknown = await res.clone().json().catch(() => undefined);
  const shown = withWaitingWrites(path, answer, authorization);
  if (shown === answer) return res;
  return new Response(JSON.stringify(shown), { status: res.status, statusText: res.statusText, headers: res.headers });
}

function parseBody(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
