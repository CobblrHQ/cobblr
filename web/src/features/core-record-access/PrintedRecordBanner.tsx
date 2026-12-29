// The banner on a page made for printing, which has no record panels to bring it.
import { useEffect } from "react";
import { useQuery } from "@tanstack/react-query";
import { LabelBanner } from "@cobblr/platform-web";
import { api } from "../../lib/api";

export function PrintedRecordBanner({ slug, records }: { slug: string; records: ReadonlyArray<{ kind: string; id: string }> }) {
  const used = useQuery({ queryKey: ["record-labels-used", slug], queryFn: () => api.recordLabelsUsed(slug), staleTime: 5 * 60_000 });
  const read = useQuery({
    queryKey: ["record-labels-printed", slug, ...records.map((r) => r.id)],
    queryFn: async () => {
      const each = await Promise.all(records.map(async (r) => ({ ...r, labels: (await api.recordAccess(slug, r.kind, r.id)).labels })));
      return each.filter((r) => r.labels.length);
    },
    enabled: used.data === true,
  });
  const labelled = read.data;
  useEffect(() => {
    if (!labelled?.length) return;
    const printed = () => labelled.forEach((r) => void api.recordPrinted(slug, r.kind, r.id).catch(() => undefined));
    window.addEventListener("beforeprint", printed);
    return () => window.removeEventListener("beforeprint", printed);
  }, [labelled, slug]);
  return <LabelBanner labels={labelled?.flatMap((r) => r.labels) ?? []} />;
}
