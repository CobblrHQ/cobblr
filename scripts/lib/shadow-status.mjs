// The uncached run's shadow check, said where the release can read it (#9987): the commit statuses "shadow / unit" and
// "shadow / lint" on the commit it ran on. failure: the verdict cache would have reused a pass for something that failed
// here, so a set run's verdict could be wrong and the release holds (scripts/ci/release-full-run.mjs --shadow).
// success: every reused pass also passed uncached, which lifts an earlier miss. A log line is not a record.
export const SHADOW_CONTEXTS = { unit: "shadow / unit", lint: "shadow / lint" };

/** PURE. Which check a status row belongs to, its shard rows included, or null. */
export const shadowSuite = (context) => Object.values(SHADOW_CONTEXTS).find((c) => context === c || String(context).startsWith(`${c} (`)) ?? null;

/**
 * Where to post, or null. TAKEN FROM THE ENVIRONMENT, never left in it: the runners start tests and lints that run these
 * runners again, and none of those may post onto the commit. Nothing posts from inside a test run either.
 * @param {Record<string, string | undefined>} env
 */
export function takeShadowPost(env = process.env) {
  const on = env.COBBLR_SHADOW_STATUS === "1";
  // A SHARD SAYS ITS OWN ROW: two shards writing one context would let the clean one hide the other's miss.
  const shard = env.COBBLR_UNIT_SHARD || "";
  delete env.COBBLR_SHADOW_STATUS;
  const { GITHUB_SERVER_URL: server, GITHUB_REPOSITORY: repo, GITHUB_SHA: sha, GATE_TOKEN: token, GITHUB_RUN_NUMBER: run } = env;
  if (!on || env.VITEST || !server || !repo || !sha || !token) return null;
  return { url: `${server}/api/v1/repos/${repo}/statuses/${sha}`, token, target: `${server}/${repo}/actions/runs/${run ?? 0}`, shard };
}

/**
 * Post one reading. Never throws; a post that fails is said as an error, since a miss nobody can read holds nothing.
 * @param {ReturnType<typeof takeShadowPost>} to
 * @param {"unit" | "lint"} suite
 * @param {string[]} misses  what the cache would have reused and failed
 */
export async function postShadow(to, suite, misses, { tries = 3, waitMs = 10_000 } = {}) {
  if (!to) return false;
  const body = JSON.stringify({
    context: suite === "unit" && to.shard ? `${SHADOW_CONTEXTS[suite]} (${to.shard})` : SHADOW_CONTEXTS[suite],
    state: misses.length ? "failure" : "success",
    description: (misses.length ? `SHADOW MISS: ${misses.length} reused pass(es) failed uncached: ${misses.join(", ")}` : "every pass the cache would have reused passed uncached").slice(0, 250),
    target_url: to.target,
  });
  let said = "";
  for (let t = 1; t <= tries; t++) {
    try {
      const r = await fetch(to.url, { method: "POST", headers: { authorization: `token ${to.token}`, "content-type": "application/json" }, body, signal: AbortSignal.timeout(20_000) });
      if (r.ok) return true;
      said = `HTTP ${r.status}`;
    } catch (e) {
      said = String(e?.message ?? e);
    }
    if (t < tries) await new Promise((r) => setTimeout(r, waitMs));
  }
  console.error(`::error::[verdicts] could not post ${SHADOW_CONTEXTS[suite]} (${said}): the release cannot read this run's shadow check`);
  return false;
}
