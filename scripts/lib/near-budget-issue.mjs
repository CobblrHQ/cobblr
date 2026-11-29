// The one issue a quiet-box audit keeps of the unit cases near their budget (#9832).
//
// A timing measure never fails CI or a merge set (a guard red on timing is a
// flake of its own), so the cases vitest-near-budget-reporter.mjs names are
// kept here instead: one open issue, found by listing open issues and matching
// the exact title (never a ranked title search), its body rewritten with the
// latest audit each time. The audit is a deliberate run on a quiet box:
//
//   COBBLR_NEAR_BUDGET_AUDIT=1 FORGE=<forge url> FORGE_TOKEN=<token> pnpm test:unit

export const NEAR_BUDGET_TITLE = "[near its budget] unit cases that a busy box times out";

/** The issue body for one audit's named cases. */
export function nearBudgetBody(lines, { when, load }) {
  return [
    "<!-- by:near-budget-audit -->",
    `Unit cases that used over 60% of their budget on a quiet box (${when}, load ${load}). Each passes now and times out once the box is busy (#9832).`,
    "",
    "Fix each one: warm what it loads in a beforeAll, or give its file its own budget with worn() from scripts/lib/load-factor.mjs.",
    "",
    ...lines.map((l) => `- ${l}`),
    "",
    "Rewritten by each quiet-box audit (`COBBLR_NEAR_BUDGET_AUDIT=1 pnpm test:unit`).",
  ].join("\n");
}

/**
 * Opens the issue, or rewrites the open one. Returns its number, or null when the forge could not be asked.
 * @param {string[]} lines
 * @param {{ forge: string, repo: string, token: string, when: string, load: string, fetchImpl?: typeof fetch }} o
 */
export async function fileNearBudget(lines, { forge, repo, token, when, load, fetchImpl = fetch }) {
  const api = (path, init = {}) =>
    fetchImpl(`${forge.replace(/\/$/, "")}/api/v1/repos/${repo}${path}`, {
      ...init,
      headers: { authorization: `token ${token}`, "content-type": "application/json", ...(init.headers ?? {}) },
    });
  const body = nearBudgetBody(lines, { when, load });
  let open = null;
  for (let page = 1; page <= 20 && !open; page++) {
    const res = await api(`/issues?state=open&type=issues&page=${page}&limit=50`);
    if (!res.ok) return null;
    const list = await res.json();
    if (!Array.isArray(list) || !list.length) break;
    open = list.find((i) => String(i.title ?? "").trim() === NEAR_BUDGET_TITLE) ?? null;
  }
  if (open) {
    const res = await api(`/issues/${open.number}`, { method: "PATCH", body: JSON.stringify({ body }) });
    return res.ok ? open.number : null;
  }
  const res = await api(`/issues`, { method: "POST", body: JSON.stringify({ title: NEAR_BUDGET_TITLE, body }) });
  return res.ok ? ((await res.json()).number ?? null) : null;
}
