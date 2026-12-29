// Pick roles and people a record or a label is kept to.
import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { QueryError, SearchInput } from "@cobblr/platform-web";
import { foldForSearch } from "@cobblr/platform-contract/search-text";
import { api } from "../../lib/api";

const GROUPS = [
  { group: "role", title: "Roles" },
  { group: "custom_role", title: "Custom roles" },
  { group: "person", title: "People" },
] as const;

export function AudiencePicker({ slug, value, onChange }: { slug: string; value: readonly string[]; onChange: (next: string[]) => void }) {
  const [find, setFind] = useState("");
  const q = useQuery({ queryKey: ["access-audience", slug], queryFn: () => api.accessAudience(slug), staleTime: 60_000 });
  const items = q.data?.items ?? [];
  const wanted = foldForSearch(find.trim());
  const shown = useMemo(() => items.filter((c) => !wanted || foldForSearch(c.label).includes(wanted)), [items, wanted]);
  if (q.isError) return <QueryError what="the roles and people here" onRetry={() => void q.refetch()} />;
  const toggle = (p: string) => onChange(value.includes(p) ? value.filter((v) => v !== p) : [...value, p]);
  return (
    <div className="space-y-2">
      {items.length > 12 && <SearchInput size="lg" value={find} onChange={setFind} placeholder="Find a role or person" aria-label="Find a role or person" />}
      <div className="rounded-md border border-line dark:border-slate-700 p-2 space-y-3">
        {GROUPS.map(({ group, title }) => {
          const list = shown.filter((c) => c.group === group);
          if (!list.length) return null;
          return (
            <fieldset key={group}>
              <legend className="text-xs text-muted dark:text-slate-400 px-1">{title}</legend>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-x-3">
                {list.map((c) => (
                  <label key={c.principal} className="flex min-h-11 items-center gap-2 px-1 cursor-pointer rounded hover:bg-subtle/50 dark:hover:bg-slate-800/40 min-w-0">
                    <input type="checkbox" checked={value.includes(c.principal)} onChange={() => toggle(c.principal)} className="accent-cobble-500 shrink-0" />
                    <span className="text-sm text-content dark:text-mortar-100 break-words min-w-0">{c.label}</span>
                  </label>
                ))}
              </div>
            </fieldset>
          );
        })}
        {!q.isLoading && !shown.length && <p className="px-1 text-sm text-muted">No role or person matches that.</p>}
      </div>
      <p className="text-xs text-muted dark:text-slate-400">The workspace&apos;s owner can always open it.</p>
    </div>
  );
}
