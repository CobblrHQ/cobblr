import { roleSatisfies } from "@cobblr/platform-contract/org-roles";

/** What a job's input and output carry belongs to the person who asked and to
 *  the workspace's admins; anyone else reads its state, title and times. */
export function jobFor<T extends { requested_by: string | null; input: unknown; output: unknown; files: unknown[]; needs: unknown }>(
  viewer: { role: string; userId: string | null },
  job: T,
): T {
  if (roleSatisfies(viewer.role, ["admin"])) return job;
  if (job.requested_by !== null && job.requested_by === viewer.userId) return job;
  return { ...job, input: null, output: null, files: [], needs: null };
}
