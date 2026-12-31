// An app on a wall (#10294): `?display=full` on an app's address draws the app alone. Everything of Cobblr's that
// floats over a page asks here first, since none of it belongs on a screen nobody stands at.
const APP_ADDRESS = /\/(portal\/[^/]+\/app|apps)\/[^/]+/;

export function isFullDisplay(at: { pathname: string; search: string }): boolean {
  return APP_ADDRESS.test(at.pathname) && new URLSearchParams(at.search).get("display") === "full";
}

/** This address's query, with full screen put on or taken off; the rest of it stays. */
export function displaySearch(search: string, full: boolean): string {
  const q = new URLSearchParams(search);
  if (full) q.set("display", "full");
  else q.delete("display");
  const s = q.toString();
  return s ? `?${s}` : "";
}
