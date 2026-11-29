// What the station says when something it asked for failed (#9806).
//
// The edge bridge copies this folder into its offline station, so the station
// cannot import platform-web's errorSentence. It says the same thing the same
// way: a sentence the station's own code or the bridge wrote is said as it is;
// a browser's or a program's own text ("Failed to fetch", "NetworkError",
// "TypeError: ...") never is, and the place's own sentence stands in for it.

const DEVELOPERS = new Set(["TypeError", "RangeError", "ReferenceError", "SyntaxError"]);

export function stationFailure(e: unknown, fallback: string): string {
  if (typeof DOMException !== "undefined" && e instanceof DOMException) return fallback;
  if (!(e instanceof Error) || DEVELOPERS.has(e.name)) return fallback;
  // failure-text-ok: this is the station's sentence reader; a sentence its own code or the bridge wrote is said as it is.
  return e.message.trim() || fallback;
}
