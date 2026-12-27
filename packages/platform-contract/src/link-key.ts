/** Identity of a saved page, independent of tracking and address spelling. */
export function canonicalLink(value: string): string {
  const u = new URL(value);
  const params = [...u.searchParams].filter(([k]) => !/^(utm_|fbclid$|gclid$|ref$)/i.test(k));
  const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
  params.sort(([ak, av], [bk, bv]) => compare(ak, bk) || compare(av, bv));
  const query = new URLSearchParams(params).toString();
  return `${u.hostname.toLowerCase().replace(/^www\./, "")}${u.port ? `:${u.port}` : ""}${u.pathname.replace(/\/+$/, "")}${query ? `?${query}` : ""}`;
}
