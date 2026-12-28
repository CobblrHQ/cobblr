// While an operator views a workspace as one of its members ("View as"), every
// request to that workspace must say so. The app's own client did; a module
// page's client and the pages that call fetch themselves did not, so they went
// out as the operator: "Org not found" on every module page, or, where the
// operator is a member too, their own view and their own writes with no
// read-only guard. The key is added here, for whoever asks.

export const VIEW_KEY_HEADER = "X-Impersonation";

let viewKey: () => string | null = () => null;

/** The app says where the current view's key is read (web/src/lib/impersonation.ts). */
export function configureViewKey(read: () => string | null): void {
  viewKey = read;
}

/** Only this server's workspace routes get the key: never another host. */
export function isWorkspaceCall(url: string, origin: string): boolean {
  try {
    const u = new URL(url, origin);
    return u.origin === origin && u.pathname.startsWith("/api/v1/orgs/");
  } catch {
    return false;
  }
}

/** The headers to send, with the view's key when a view is open and none is set. */
export function withViewKey(headers: HeadersInit | undefined, url: string, origin: string): Headers | null {
  const key = viewKey();
  if (!key || !isWorkspaceCall(url, origin)) return null;
  const h = new Headers(headers);
  if (!h.has(VIEW_KEY_HEADER)) h.set(VIEW_KEY_HEADER, key);
  return h;
}

/** Put the key on every workspace request the page sends, however it was built. */
export function installViewKey(win: Window & typeof globalThis): void {
  const send = win.fetch.bind(win);
  win.fetch = (input, init) => {
    const asked = input instanceof Request ? input : null;
    const headers = withViewKey(init?.headers ?? asked?.headers, asked ? asked.url : String(input), win.location.origin);
    return headers ? send(input, { ...init, headers }) : send(input, init);
  };
}
