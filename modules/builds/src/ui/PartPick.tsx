// Choose a part from everything kept in stock.
import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { QueryError, SearchInput } from "@cobblr/platform-web";
import type { BuildsApi, PartOption } from "./api.js";
import { button, listBox } from "./revisions-shared.js";

export function PartPick({ api, have = new Set(), busy, onPick, onCancel }: { api: BuildsApi; have?: ReadonlySet<string>; busy?: boolean; onPick: (p: PartOption) => void; onCancel: () => void }) {
  // search-not-kept: a part picker, not a list's search.
  const [q, setQ] = useState("");
  const [asked, setAsked] = useState("");
  useEffect(() => {
    const t = setTimeout(() => setAsked(q.trim()), 250);
    return () => clearTimeout(t);
  }, [q]);
  const found = useQuery({ queryKey: ["builds-component-search", "part", asked], queryFn: () => api.searchParts(asked), enabled: asked.length > 0 });
  const items = (found.data ?? []).filter((p) => !have.has(p.id));
  return (
    <div className="space-y-2">
      <SearchInput value={q} onChange={setQ} placeholder="Search what you keep in stock…" aria-label="Search what you keep in stock" />
      {found.isError && <QueryError what="what you keep in stock" onRetry={() => void found.refetch()} />}
      {found.isSuccess && !items.length && <p className="text-sm text-muted">Nothing kept in stock matches.</p>}
      {items.length > 0 && (
        <ul className={listBox}>
          {items.map((p) => (
            <li key={p.id}>
              <button type="button" disabled={busy} onClick={() => onPick(p)} className="flex min-h-11 w-full flex-wrap items-center gap-2 px-3 py-2 text-left text-sm hover:bg-subtle disabled:opacity-50 dark:hover:bg-slate-800">
                <span className="min-w-0 break-words">{p.title}</span>
                {p.collection && <span className="text-xs text-muted">in {p.collection}</span>}
              </button>
            </li>
          ))}
        </ul>
      )}
      <button type="button" className={button} onClick={onCancel}>Cancel</button>
    </div>
  );
}
