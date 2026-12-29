// The address a request log line shows. Secrets travel in web addresses (a
// stream ticket, an OAuth code and state, a public page's token, the calendar
// feed's token, an inbound webhook's token), so the log shows the route and
// not the secret.

const MASKED = ":secret";

/** Path shapes whose token segment is replaced; the capture group is the secret. */
const PATH_SECRETS: RegExp[] = [
  /^(\/api\/v1\/public\/(?:scan-export\/|external-stop\/|external-reply\/)?)[^/?]+/,
  /^(\/api\/v1\/calendar\/)[^/?]+/,
  /^(\/api\/v1\/invites\/)[^/?]+/,
  /^(\/api\/v1\/auth\/signup-invite\/)[^/?]+/,
  /^(\/api\/v1\/qr\/)[^?]+/,
  /^(\/api\/v1\/integrations\/[^/?]+\/)[^/?]+/,
  /^(\/api\/v1\/hooks\/)[^?]+/,
];

const QUERY_SECRETS = new Set(["ticket", "token", "code", "state", "client_state", "link_code", "access_token", "refresh_token", "key", "secret", "sig", "signature", "t"]);

export function maskUrl(url: string | undefined): string {
  if (!url) return "-";
  const q = url.indexOf("?");
  let path = q === -1 ? url : url.slice(0, q);
  const query = q === -1 ? "" : url.slice(q + 1);
  for (const re of PATH_SECRETS) {
    if (re.test(path)) {
      path = path.replace(re, `$1${MASKED}`);
      break;
    }
  }
  if (!query) return path;
  const masked = query
    .split("&")
    .map((pair) => {
      const eq = pair.indexOf("=");
      const name = (eq === -1 ? pair : pair.slice(0, eq)).toLowerCase();
      return QUERY_SECRETS.has(name) && eq !== -1 ? `${pair.slice(0, eq)}=${MASKED}` : pair;
    })
    .join("&");
  return `${path}?${masked}`;
}
