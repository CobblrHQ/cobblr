// "What happened here" (#10067): the api's sentences, newest first, what one
// start set off kept together. Nothing is worded here.
import { Link } from "react-router-dom";
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Loader2 } from "lucide-react";
import { relativeTime } from "@cobblr/platform-web";
import { api, type StoryLine } from "../../lib/api";
import { FEED_SCROLL } from "../../lib/feed";

/** Lines that share a start, in the order they came. */
export function chainsOf(lines: readonly StoryLine[]): StoryLine[][] {
  const out: StoryLine[][] = [];
  for (const line of lines) {
    const last = out[out.length - 1];
    if (last && line.chain_id && last[0]!.chain_id === line.chain_id) last.push(line);
    else out.push([line]);
  }
  return out;
}

export function StoryList({ lines }: { lines: readonly StoryLine[] }) {
  return (
    <ul data-testid="story" className={"space-y-2 " + FEED_SCROLL}>
      {chainsOf(lines).map((chain, n) => (
        <li key={`${chain[0]!.at}-${n}`} className={chain.length > 1 ? "border-l-2 border-line dark:border-slate-700 pl-2 space-y-1.5" : ""}>
          {chain.map((line, i) => (
            <div key={`${line.entry_id ?? line.said}-${i}`} data-testid="story-line" className="text-sm break-words">
              <div className="flex items-baseline gap-2">
                <span className="min-w-0 flex-1 text-content dark:text-mortar-200">{line.href ? <Link to={line.href} className="text-accent underline">{line.said}</Link> : line.said}</span>
                <span className="shrink-0 tabular-nums text-[10px] text-faint" title={new Date(line.at).toLocaleString()}>
                  {relativeTime(line.at)}
                </span>
              </div>
              {(line.led_to.length > 0 || line.why) && (
                <div className="text-xs text-muted dark:text-slate-400">
                  {line.led_to.map((said) => <div key={said}>{said}</div>)}
                  {line.why && <div>Why: {line.why}</div>}
                  {line.times > 1 && <div>Decided {line.times} times.</div>}
                </div>
              )}
            </div>
          ))}
        </li>
      ))}
    </ul>
  );
}

function Read({ slug, of, empty }: { slug: string; of: Parameters<typeof api.whatHappened>[1]; empty: string }) {
  const q = useQuery({ queryKey: ["what-happened", slug, of], queryFn: () => api.whatHappened(slug, of), enabled: !!slug });
  if (q.isLoading) return <Loader2 size={14} className="animate-spin text-faint" />;
  if (q.isError) return <p className="text-sm text-ember-600 dark:text-ember-400">Could not read what happened: {(q.error as Error).message}</p>;
  if (!q.data?.items.length) return <p className="text-sm text-muted dark:text-slate-400">{q.data?.empty ?? empty}</p>;
  return (
    <>
      <StoryList lines={q.data.items} />
      {q.data.truncated && <p className="text-xs text-faint">Only the newest are shown. Pick a shorter time.</p>}
    </>
  );
}

const WINDOWS = [{ days: 1, label: "Last day" }, { days: 7, label: "Last week" }, { days: 30, label: "Last month" }];

export function WhatHappened({ slug, kind, id }: { slug: string; kind: string; id: string }) {
  const [days, setDays] = useState(1);
  // To the hour, so re-rendering does not ask again.
  const from = new Date(Math.floor(Date.now() / 3_600_000) * 3_600_000 - days * 86_400_000).toISOString();
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap gap-2 text-xs">
        {WINDOWS.map((w) => (
          <button key={w.days} type="button" aria-pressed={days === w.days} onClick={() => setDays(w.days)} className={`rounded-full border px-3 py-1 ${days === w.days ? "border-accent text-accent" : "border-line dark:border-slate-700 text-muted"}`}>
            {w.label}
          </button>
        ))}
      </div>
      <Read slug={slug} of={{ kind, id, from }} empty={`No history was recorded here since ${new Date(from).toLocaleString()}. Readings, rules, changes and message delivery decisions would appear here when recorded. Earlier decisions cannot be reconstructed.`} />
    </div>
  );
}

/** "Why?" on a history line or a notification: everything that one start set off. */
export function Why({ slug, chain }: { slug: string; chain: string }) {
  const [open, setOpen] = useState(false);
  return (
    <div onClick={(e) => e.stopPropagation()}>
      <button type="button" aria-expanded={open} onClick={() => setOpen((o) => !o)} className="py-1 text-xs text-accent hover:underline">
        {open ? "Hide why" : "Why?"}
      </button>
      {open && (
        <div className="mt-1 rounded-lg border border-line dark:border-slate-700 p-2">
          <Read slug={slug} of={{ chain }} empty="No readable history was recorded since this start. Its reading, rule, changes and message delivery decisions would appear here when recorded. Earlier decisions cannot be reconstructed." />
        </div>
      )}
    </div>
  );
}
