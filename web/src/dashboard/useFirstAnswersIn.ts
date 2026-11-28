import { useEffect, useState, useSyncExternalStore } from "react";
import { useQueryClient, type Query, type QueryClient } from "@tanstack/react-query";

/** A read the page is still waiting on for its first answer: in use, and with
 *  nothing to show yet. A read drawn from this device's copy has its answer
 *  already, and refreshing it is not waiting. */
export function waitsForFirstAnswer(q: Query): boolean {
  return q.isActive() && q.state.data === undefined && q.state.status === "pending";
}

function waiting(qc: QueryClient): number {
  return qc.getQueryCache().findAll({ predicate: waitsForFirstAnswer }).length;
}

/** True once every read on the page has had its first answer, and from then
 *  on. A page drawn from this device's copy is settled as it mounts; judging
 *  it by every read going quiet held it open until the page's refresh
 *  answered, and the grid then folded its empty tiles 109 px up under a
 *  finger (#9561, #9640). A section that waits on this marks itself
 *  aria-busy until then, so the dashboard's gate shows the page only once it
 *  has settled. */
export function useFirstAnswersIn(): boolean {
  const qc = useQueryClient();
  const count = useSyncExternalStore(
    (cb) => qc.getQueryCache().subscribe(cb),
    () => waiting(qc),
  );
  const [settled, setSettled] = useState(false);
  // The live count, not the render's, and after the commit: the tiles' reads
  // are built while they render and in use once their own effects have run,
  // which is before this one's.
  useEffect(() => {
    if (!settled && waiting(qc) === 0) setSettled(true);
  }, [count, qc, settled]);
  return settled;
}
