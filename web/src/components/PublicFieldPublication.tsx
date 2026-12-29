import { useMutation, useQuery } from "@tanstack/react-query";
import { errorSentence, QueryError, useToast } from "@cobblr/platform-web";
import { api } from "../lib/api";
import { useKindLabels } from "../lib/useKindLabels";

export function PublicFieldPublication({ slug, id, target = "surfaces" }: { slug: string; id: string; target?: "surfaces" | "portal" | "calendar" }) {
  const toast = useToast();
  const labels = useKindLabels(slug);
  const choices = useQuery({ queryKey: ["surface-fields", slug, target, id], queryFn: () => target === "surfaces" ? api.surfaceFields(slug, id) : api.publicationFields(slug, target) });
  const pending = (choices.data?.fields ?? []).filter((f) => !f.published);
  const publish = useMutation({
    mutationFn: async (fields: typeof pending) => {
      for (const kind of new Set(fields.map((f) => f.kind))) await api.publishPublicFields(slug, target, id, kind, fields.filter((f) => f.kind === kind).map((f) => f.name));
    },
    onSuccess: () => { void choices.refetch(); toast.success("Fields published."); },
    onError: (error: unknown) => toast.error(errorSentence(error)),
  });
  return <section className="space-y-2 text-sm">
    <h3 className="text-sm font-semibold">Unpublished fields</h3>
    <p className="text-muted">New fields stay off this link until you publish them. Visibility rules still apply.</p>
    {choices.isLoading && <p>Loading…</p>}
    {choices.isError && <QueryError what="fields" onRetry={() => void choices.refetch()} />}
    {pending.map((f) => <div key={`${f.kind}:${f.name}`} className="flex flex-wrap items-center gap-2"><span>{labels.collection(f.kind)}: {f.label}</span><button type="button" disabled={publish.isPending} onClick={() => publish.mutate([f])} className="rounded px-3 py-2 text-sm text-accent hover:underline">Publish</button></div>)}
    {pending.length > 0 && <button type="button" disabled={publish.isPending} onClick={() => publish.mutate(pending)} className="rounded px-3 py-2 text-sm text-accent hover:underline">Publish all current fields</button>}
  </section>;
}
