// @ts-check
// A published version is never overwritten (publish-packages.yml), so a published package whose shipped source changed
// without a new version is never published: its dependants ship against code the registry does not have. On 2026-12-29
// @cobblr/platform-web used what no published platform-contract had, and an app built from the registry did not typecheck.
import { publishOrder, shippedPaths } from "./package-publish.mjs";

/** The packages publish-packages.yml names on its publish command. Throws when the command cannot be read. */
export function publishRoots(workflowText) {
  const roots = workflowText.match(/publish-packages\.mjs((?:\s+@[\w./-]+)+)/)?.[1]?.trim().split(/\s+/);
  if (!roots?.length) throw new Error("publish-packages.yml names no packages to publish: this check reads them from its command");
  return roots;
}

/**
 * One message per published package whose shipped source changed and whose version is the base's.
 * @param {{ roots: string[], workspace: Record<string, any>, dirs: Record<string, string>, changed: string[],
 *   baseVersion: (dir: string) => string | undefined, manifestText: (dir: string) => string }} o
 */
export function unbumpedPackages({ roots, workspace, dirs, changed, baseVersion, manifestText }) {
  const out = [];
  for (const name of publishOrder(roots, workspace)) {
    const dir = dirs[name];
    const version = workspace[name].version;
    const shipped = shippedPaths(workspace[name]).map((p) => `${dir}/${p}`);
    const hit = changed.filter((f) => shipped.some((p) => f === p || f.startsWith(`${p}/`)) && !/\.test\.(tsx?|mjs)$|\/__tests__\/|\.md$/.test(f));
    // A package new since the base publishes its first version as it is.
    if (!hit.length || baseVersion(dir) !== version) continue;
    const line = manifestText(dir).split("\n").findIndex((l) => /^\s*"version":/.test(l)) + 1;
    out.push(
      `${name}: ${hit.length} shipped file(s) changed (${hit[0]}) and the version is still "${version}", so it is never published. ` +
        `Raise "version" in ${dir}/package.json, line ${line}.`,
    );
  }
  return out;
}
