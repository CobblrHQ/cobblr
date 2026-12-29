// The sentences of "what happened here", written by code (#10067). Pure: what
// a reader may see is decided before anything reaches this.

export interface StoryLine {
  at: string;
  said: string;
  /** The rule, when an automatic act (or a decision not to act) gave one. */
  why: string | null;
  led_to: string[];
  chain_id: string | null;
  from: "history" | "message" | "module";
  /** The history entry's id, when it is one. */
  entry_id: number | null;
  times: number;
  href?: string | null;
}

const CHANNELS: Record<string, string> = {
  in_app: "Bell",
  browser_push: "Phone",
  discord: "Discord",
  discord_dm: "Discord message",
  slack: "Slack",
  email: "Email",
  sms: "Text message",
  webhook: "Webhook",
};

/** Where one message went, channel by channel. */
export function wentTo(deliveredVia: readonly string[], outcomes: Record<string, string> | null): string[] {
  const all: Record<string, string> = { ...(outcomes ?? {}) };
  for (const c of deliveredVia) all[c] = "accepted";
  return Object.entries(all).map(([channel, outcome]) => {
    const name = CHANNELS[channel] ?? channel;
    return outcome === "aged-out" ? `${name}: not sent because it waited more than seven days.` : outcome === "turned-off" ? `${name}: not sent because this channel was turned off.` : outcome === "no-adapter" ? `${name}: not sent because this channel is unavailable.` : outcome === "accepted" ? `${name}: accepted.` : outcome === "on-phone" ? `${name}: not sent because the phone took it.` : outcome === "waiting" ? `${name}: waiting to be sent.` : `${name}: not accepted.`;
  });
}

/** Newest first, one start's lines kept together: a chain stands where its
 *  newest line is, newest first within it. */
export function inChains(lines: readonly StoryLine[]): StoryLine[] {
  const sorted = [...lines].sort((a, b) => Date.parse(b.at) - Date.parse(a.at) || (b.entry_id ?? 0) - (a.entry_id ?? 0));
  const groups = new Map<string, StoryLine[]>();
  sorted.forEach((l, i) => {
    const key = l.chain_id ?? `alone:${i}`;
    const group = groups.get(key);
    if (group) group.push(l);
    else groups.set(key, [l]);
  });
  return [...groups.values()].flat();
}

/** A record history entry as a story line. */
export function historyLine(e: { id: number; summary: string; occurred_at: Date | string; chain_id: string | null; because: { rule?: string; ledTo?: string[]; times?: number; lastAt?: string } | null; actor: { display_name: string | null } | null; subject?: { href: string } }): StoryLine {
  const said = e.summary.trim();
  return {
    at: e.because?.lastAt ?? new Date(e.occurred_at).toISOString(),
    said: /[.?!]$/.test(said) ? said : `${said}.`,
    why: e.because?.rule ?? null,
    led_to: e.because?.ledTo ?? [],
    chain_id: e.chain_id,
    from: "history",
    entry_id: Number(e.id),
    times: e.because?.times ?? 1,
    href: e.subject?.href ?? null,
  };
}

export function messageLine(m: { message: string; created_at: Date | string; chain_id: string | null; delivered_via: readonly string[] | null; outcomes: Record<string, string> | null; href?: string | null }): StoryLine {
  return { at: new Date(m.created_at).toISOString(), said: `You were sent: ${m.message}`, why: null, led_to: wentTo(m.delivered_via ?? [], m.outcomes), chain_id: m.chain_id, from: "message", entry_id: null, times: 1, href: m.href ?? null };
}
