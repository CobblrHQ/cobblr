// How one kind of notification reaches you (#9949): the notifications page
// sends a kind by priority (the bell always, your phone from high up, Discord
// when connected), and this is where a single kind says otherwise: "assistant
// print starts: the bell and my phone, not Discord". Kinds are grouped under
// the app or part of Cobblr that sends them and named in words; a kind you
// have not touched follows your settings above. The bell always keeps it.
import { useMemo } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { errorSentence, useToast } from "@cobblr/platform-web";
import { api, type KindChannelId } from "../lib/api";
import { useDiscordStatus } from "../lib/useDiscordStatus";

export const KIND_CHANNELS_KEY = ["kind-channels"] as const;

type Choice = "default" | "bell" | "push" | "discord" | "push+discord";

const toChoice = (channels: KindChannelId[] | null): Choice => {
  if (channels === null) return "default";
  const push = channels.includes("browser_push");
  const discord = channels.includes("discord_dm");
  return push && discord ? "push+discord" : push ? "push" : discord ? "discord" : "bell";
};
const toChannels = (c: Choice): KindChannelId[] | null =>
  c === "default" ? null : c === "bell" ? [] : c === "push" ? ["browser_push"] : c === "discord" ? ["discord_dm"] : ["browser_push", "discord_dm"];

const WORDS: Record<Choice, string> = {
  default: "Follow my settings",
  bell: "The bell only",
  push: "The bell and my phone or computer",
  discord: "The bell and Discord",
  "push+discord": "The bell, my phone or computer, and Discord",
};

export function KindChannelsCard() {
  const qc = useQueryClient();
  const toast = useToast();
  const q = useQuery({ queryKey: KIND_CHANNELS_KEY, queryFn: () => api.meKindChannels(), staleTime: 60_000 });
  const discord = useDiscordStatus();
  const hasDiscord = discord.data?.verified ?? false;
  const save = useMutation({
    mutationFn: (b: { event_type: string; channels: KindChannelId[] | null }) => api.setKindChannels(b.event_type, b.channels),
    onSuccess: (r) => {
      toast.success(r.summary);
      void qc.invalidateQueries({ queryKey: KIND_CHANNELS_KEY });
    },
    onError: (e) => toast.error(errorSentence(e, "Couldn't save that")),
  });

  const groups = useMemo(() => {
    const out = new Map<string, NonNullable<typeof q.data>["kinds"]>();
    for (const k of q.data?.kinds ?? []) out.set(k.group, [...(out.get(k.group) ?? []), k]);
    return [...out.entries()];
  }, [q.data]);
  if (!q.data) return null;
  const options = (Object.keys(WORDS) as Choice[]).filter((c) => hasDiscord || (c !== "discord" && c !== "push+discord"));

  return (
    <div className="rounded-lg border border-line dark:border-slate-700 p-4 space-y-3" data-testid="kind-channels-card">
      <div>
        <div className="font-medium text-content dark:text-mortar-100">One kind at a time</div>
        <p className="text-sm text-muted dark:text-slate-400">
          Pick how a single kind of notification reaches you, whatever its priority. The bell always keeps it. A kind you leave on
          “Follow my settings” goes where your settings above send it.
        </p>
      </div>
      {q.data.families.length > 0 && (
        <ul className="text-xs text-muted dark:text-slate-400 space-y-0.5" data-testid="kind-channels-families">
          {q.data.families.map((f) => (
            <li key={f.event_type}>{f.label}: {WORDS[toChoice(f.channels)].toLowerCase()}</li>
          ))}
        </ul>
      )}
      {groups.map(([group, kinds]) => {
        const changed = kinds.filter((k) => k.channels !== null).length;
        return (
          <details key={group} className="rounded border border-line/60 dark:border-slate-800" open={changed > 0}>
            <summary className="cursor-pointer px-3 py-2 text-sm font-medium text-content dark:text-mortar-100">
              {group}
              {changed > 0 && <span className="ml-2 text-xs font-normal text-accent">{changed} changed</span>}
            </summary>
            <ul className="divide-y divide-line/60 dark:divide-slate-800">
              {kinds.map((k) => (
                <li key={k.event_type} className="px-3 py-2 flex flex-wrap items-center gap-x-3 gap-y-1" data-kind={k.event_type}>
                  <div className="min-w-0 flex-1 basis-56">
                    <div className="text-sm text-content dark:text-mortar-100">{k.label}</div>
                    {k.description && <div className="text-xs text-faint">{k.description}</div>}
                  </div>
                  <select
                    aria-label={`How “${k.label}” reaches you`}
                    value={toChoice(k.channels)}
                    disabled={save.isPending}
                    onChange={(e) => save.mutate({ event_type: k.event_type, channels: toChannels(e.target.value as Choice) })}
                    className="px-2 py-1 text-sm border border-line dark:border-slate-600 rounded bg-surface dark:bg-slate-900"
                  >
                    {options.map((c) => (
                      <option key={c} value={c}>{WORDS[c]}</option>
                    ))}
                  </select>
                </li>
              ))}
            </ul>
          </details>
        );
      })}
    </div>
  );
}
