// One feedback report, rendered the same way wherever it came from.
//
// Moved out of web/src/pages/AdminConsole.tsx so the ops hub can render the SAME
// component against its cross-instance mirror instead of growing another copy — it grew
// two already, and the second one was visibly worse than this. See feedback-source.ts
// for the seam and docs/design-decisions/operator-console-split.md for why the hub does
// not simply proxy through an instance.
//
// The only behavioural change from the original: where it called
// `api.feedbackAttachmentRawUrl` directly it now asks the source, and a source that
// cannot serve tenant files (the hub) returns null, so the card says where the
// screenshots are instead of rendering a broken image.

import { useState } from "react";
import { describeDelivery, isOurFault, type ChannelOutcome, type DeliveryChannel } from "@cobblr/platform-contract/delivery-outcome";
import { Lightbox } from "./Lightbox";
import { useImageSrc } from "./useImageSrc";
import { EntityPhoto } from "./EntityPhoto";
import { isForeign, type FeedbackSource, type FeedbackSourceItem, type FeedbackUpdate } from "./feedback-source";

export const FEEDBACK_STATUSES = [
  "new",
  "triaged",
  "in_progress",
  "awaiting_decision",
  "backlog",
  "resolved",
  "wontfix",
] as const;

// `awaiting_decision` = the autopilot posted a spec/question card; OPEN and in the
// working queue (not hidden in backlog) until the author picks Build/Pursue/Pass/Backlog.
const FEEDBACK_STATUS_LABEL: Record<string, string> = { awaiting_decision: "awaiting you" };
export const fbStatusLabel = (s: string) => FEEDBACK_STATUS_LABEL[s] ?? s.replace(/_/g, " ");

const PRIORITY_CHIP: Record<string, string> = {
  urgent: "bg-red-100 text-red-700 dark:bg-red-900/50 dark:text-red-300",
  high: "bg-orange-100 text-orange-700 dark:bg-orange-900/50 dark:text-orange-300",
  medium: "bg-amber-100 text-amber-700 dark:bg-amber-900/40 dark:text-amber-300",
  low: "bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-400",
};

export function PriorityChip({ priority }: { priority: "urgent" | "high" | "medium" | "low" }) {
  return (
    <span
      className={
        "px-1.5 py-0.5 rounded uppercase text-[10px] font-semibold " +
        (PRIORITY_CHIP[priority] ?? PRIORITY_CHIP.low)
      }
    >
      {priority}
    </span>
  );
}

function ValidViableChip({ ok, label }: { ok: boolean | null; label: string }) {
  if (ok === null) return null;
  return (
    <span className={ok ? "text-moss-600 dark:text-moss-400" : "text-red-500 dark:text-red-400"}>
      {ok ? "✓" : "✕"} {label}
    </span>
  );
}

// A report's screenshots: thumbnails in the card, and one tap opens them all
// in the shared Lightbox, so a report with three screenshots steps through
// all three (← →, swipe, "2 of 3") instead of opening each alone (#4319).
// The raw endpoint is signed-in, so each thumbnail resolves through
// useImageSrc; the viewer does the same for the full size.
function FeedbackShots({ shots }: { shots: Array<{ key: string; name?: string; medium: string; thumb: string | null }> }) {
  const [open, setOpen] = useState<number | null>(null);
  return (
    <>
      {shots.map((s, i) => (
        <FeedbackThumb key={s.key} src={s.thumb ?? s.medium} name={s.name} onOpen={() => setOpen(i)} />
      ))}
      {open !== null && (
        <Lightbox
          items={shots.map((s, i) => ({ key: s.key, caption: s.name || `Screenshot ${i + 1}`, src: s.medium, thumb: s.thumb }))}
          index={open}
          onIndex={setOpen}
          onClose={() => setOpen(null)}
        />
      )}
    </>
  );
}

const OPEN = new Set(["new", "triaged", "in_progress", "awaiting_decision"]);

function FeedbackThumb({ src, name, onOpen }: { src: string; name?: string; onOpen: () => void }) {
  const resolved = useImageSrc(src);
  return (
    <button
      type="button"
      onClick={onOpen}
      title={name || "screenshot"}
      aria-label={`Open ${name || "the screenshot"}`}
      className="relative w-16 h-16 rounded-md overflow-hidden border border-line dark:border-slate-700 bg-subtle dark:bg-slate-800"
    >
      <EntityPhoto src={resolved} alt={name || "screenshot"} fill placeholder="…" />
    </button>
  );
}

export function FeedbackCard({
  f,
  source,
  onUpdate,
  onPostToDiscord,
  posting = false,
  onPublish,
  publishing = false,
}: {
  f: FeedbackSourceItem;
  source: Pick<FeedbackSource, "imageUrl" | "update" | "postToDiscord" | "publish">;
  onUpdate: (body: FeedbackUpdate) => void;
  /** Post this item's card to the team channel. Offered only for an open item
   *  with no card, and only where the source can do it. */
  onPostToDiscord?: () => void;
  posting?: boolean;
  /** Publish what the resolve held. Offered on a resolved item that has something unpublished. */
  onPublish?: () => void;
  publishing?: boolean;
}) {
  const [notes, setNotes] = useState(f.admin_notes ?? "");
  const [reply, setReply] = useState("");
  // Third-person "what we fixed" note for the Discord feedback-resolved post.
  const [publicSummary, setPublicSummary] = useState("");
  const ctx = (f.context ?? {}) as { url?: string; route?: string };
  const emoji =
    f.type === "bug" ? "🐛"
    : f.type === "confusing" ? "😕"
    : f.type === "idea" ? "💡"
    : f.type === "use_case" ? "🎯"
    : "•";
  // A use case is somebody describing what they want to DO, not asking for a
  // feature. Mixing the two buries the requests, so it reads as its own thing.
  const typeLabel = f.type === "use_case" ? "use case" : f.type;
  // Acting means PATCHing the deployment that OWNS the item, so the question is whether
  // the SOURCE can do that — not whether the item is local. A hub source forwards to the
  // owning instance, so a foreign item is actionable there; an instance source only ever
  // returns its own rows. A source with no `update` at all is read-only and the controls
  // are hidden rather than offered and failing.
  const canAct = !!source.update;
  // "emailed: false" reads the same whether they opted out or our sender is
  // down, so the card says WHICH — and colours it only when it is our fault.
  const delivery = (f.reply_delivery ?? {}) as Partial<Record<DeliveryChannel, ChannelOutcome>>;
  const deliveryLine = describeDelivery(delivery);
  const deliveryFault = Object.values(delivery).some((o) => o && isOurFault(o));
  return (
    <li className="rounded-xl border border-line dark:border-slate-700 bg-surface dark:bg-slate-900 p-4 text-sm space-y-2">
      <div className="flex items-center gap-2 flex-wrap text-xs">
        {f.instance_label && (
          <span className="px-1.5 py-0.5 rounded text-[10px] font-mono bg-cobble-100 text-accent dark:bg-cobble-700 dark:text-mortar-100">
            {f.instance_label}
          </span>
        )}
        <span>
          {emoji} <span className="uppercase text-accent">{typeLabel}</span>
        </span>
        {f.triage_priority && <PriorityChip priority={f.triage_priority} />}
        {f.origin === "discord" && (
          <span className="px-1.5 py-0.5 rounded text-[10px] font-mono bg-indigo-100 text-indigo-700 dark:bg-indigo-900/50 dark:text-indigo-300">
            {/* WHICH server, when we know it. One operator can run a private ops
                server and a public community one, and "somebody on my team"
                versus "a user in public" is the difference between them. */}
            {f.origin_label ? `discord · ${f.origin_label}` : "discord"}
          </span>
        )}
        <span className="text-faint dark:text-slate-500">
          {f.user_name || f.user_email || f.origin_ref?.username || "?"}
        </span>
        {/* A Discord reporter has no workspace, so the place one would go sits
            blank and reads as missing data. It is not missing: we genuinely do
            not know which install they run, or whether they self-host at all.
            Saying so beats a gap somebody has to interpret. */}
        {f.origin === "discord" && !f.workspace_slug && (
          <span
            className="text-faint dark:text-slate-500"
            title="A Discord reporter is not linked to a workspace, so we cannot tell which install they run."
          >
            · no workspace linked
          </span>
        )}
        {f.workspace_slug && (
          <span className="text-faint dark:text-slate-500">· {f.workspace_name || f.workspace_slug}</span>
        )}
        <span className="text-faint dark:text-slate-500">· {new Date(f.created_at).toLocaleString()}</span>
        <div className="flex-1" />
        {source.postToDiscord && onPostToDiscord && !f.announce_message_id && OPEN.has(f.status) && (
          <button
            type="button"
            className="text-xs rounded border border-line dark:border-slate-700 px-2 py-0.5 hover:bg-subtle dark:hover:bg-slate-800 disabled:opacity-60"
            disabled={posting}
            title="This report has no card in the team channel: it was filed while Discord was off, or its post failed."
            onClick={onPostToDiscord}
          >
            {posting ? "Posting…" : "Post to Discord"}
          </button>
        )}
        {canAct ? (
          <select aria-label="Status"
            value={f.status}
            onChange={(e) =>
              onUpdate({
                status: e.target.value,
                // On resolve, carry the "what we fixed" note into the Discord post.
                ...(e.target.value === "resolved" && publicSummary.trim()
                  ? { public_summary: publicSummary.trim() }
                  : {}),
              })
            }
            className="text-xs rounded border border-line dark:border-slate-700 bg-surface dark:bg-slate-900 px-1 py-0.5"
          >
            {FEEDBACK_STATUSES.map((s) => (
              <option key={s} value={s}>
                {fbStatusLabel(s)}
              </option>
            ))}
          </select>
        ) : (
          <span className="text-faint dark:text-slate-500 font-mono">{fbStatusLabel(f.status)}</span>
        )}
        {/* Kept even when the item IS actionable from here: the screenshots and the full
            history live on the owning instance, and this is the way to them. */}
        {isForeign(f) && f.instance_base && (
          <a
            className="text-accent hover:underline"
            href={`${f.instance_base}/admin/feedback`}
            target="_blank"
            rel="noreferrer"
          >
            open on {f.instance_label} ↗
          </a>
        )}
      </div>
      {source.publish && onPublish && (f.held_reply || (f.status === "resolved" && !f.published_at && f.held_summary)) && (
        <div className="rounded border border-amber-300 dark:border-amber-700 bg-amber-50 dark:bg-amber-950/30 p-2 space-y-1.5 text-xs" role="group" aria-label="Held until you publish">
          <div className="font-medium">Held until you publish</div>
          {f.status === "resolved" && !f.published_at && f.held_summary && (
            <div>
              <span className="text-faint dark:text-slate-500">Public card: </span>
              {f.held_summary}
            </div>
          )}
          {f.held_reply && (
            <div>
              <span className="text-faint dark:text-slate-500">To the reporter: </span>
              {f.held_reply.message ?? (f.status === "resolved" ? "the default “fixed” line" : "the default line for this status")}
            </div>
          )}
          <button
            type="button"
            className="rounded border border-line dark:border-slate-700 px-2 py-0.5 hover:bg-subtle dark:hover:bg-slate-800 disabled:opacity-60"
            disabled={publishing}
            onClick={onPublish}
          >
            {publishing ? "Publishing…" : !f.held_reply ? "Publish" : f.status === "resolved" && !f.published_at ? "Publish and send" : "Send"}
          </button>
        </div>
      )}
      <div className="text-content dark:text-mortar-100 whitespace-pre-wrap">{f.message}</div>
      {ctx.route && (
        <div className="text-[10px] font-mono text-faint dark:text-slate-500 break-all">@ {ctx.route}</div>
      )}
      {f.attachments?.length > 0 && (
        <div className="flex flex-wrap gap-2">
          <FeedbackShots
            shots={f.attachments.flatMap((a) => {
              const medium = source.imageUrl(f, a.file_id, "medium");
              return medium ? [{ key: a.file_id, name: a.name, medium, thumb: source.imageUrl(f, a.file_id, "thumb") }] : [];
            })}
          />
          {f.attachments
            .filter((a) => !source.imageUrl(f, a.file_id, "medium"))
            .map((a) => (
              <span key={a.file_id} className="text-[10px] text-faint dark:text-slate-500">
                🖼 {a.name || "screenshot"} (on {f.instance_label ?? "the instance"})
              </span>
            ))}
        </div>
      )}
      {!!f.owner_replies?.length && (
        <ul className="space-y-1 text-xs" aria-label="Replies sent on your word">
          {f.owner_replies.map((r) => (
            <li key={r.at} className="rounded border border-line dark:border-slate-700 p-2 break-words">
              <div className="text-faint dark:text-slate-500">
                Sent by {r.token}, {new Date(r.at).toLocaleString()}, on your words: "{r.owner_go}"
              </div>
              <div className="text-content dark:text-mortar-200 whitespace-pre-wrap">{r.message}</div>
            </li>
          ))}
        </ul>
      )}
      {f.followups?.length > 0 && (
        <div className="border-l-2 border-indigo-300 dark:border-indigo-700 pl-2.5 space-y-1.5">
          <div className="text-[10px] uppercase tracking-wide text-faint dark:text-slate-500">
            💬 {f.followups.length} follow-up{f.followups.length === 1 ? "" : "s"}
          </div>
          {f.followups.map((fu, i) => (
            <div key={i} className="text-xs">
              <span className="text-faint dark:text-slate-500">{fu.from}: </span>
              <span className="text-content dark:text-mortar-200 whitespace-pre-wrap">{fu.text}</span>
            </div>
          ))}
        </div>
      )}
      {f.triaged_at && (
        <div className="rounded-lg border border-line/70 dark:border-slate-800 bg-subtle/60 dark:bg-slate-800/40 p-2.5 space-y-1.5">
          <div className="flex items-center gap-2 text-[10px] uppercase tracking-wide text-faint dark:text-slate-500">
            <span>🤖 AI triage</span>
            <ValidViableChip ok={(f as { triage_valid?: boolean | null }).triage_valid ?? null} label="valid" />
            <ValidViableChip ok={(f as { triage_viable?: boolean | null }).triage_viable ?? null} label="viable" />
          </div>
          {f.triage_summary && (
            <div className="text-xs text-content dark:text-mortar-200">{f.triage_summary}</div>
          )}
          {f.triage_action && (
            <div className="text-xs text-faint dark:text-slate-400">
              <span className="font-medium text-accent">→ </span>
              {f.triage_action}
            </div>
          )}
        </div>
      )}
      {canAct && (
        <>
          <div className="flex items-end gap-2">
            <textarea
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              // Grows with what is in it, up to a point. A resolution note is
              // usually a paragraph of root cause, and one row showed a
              // sentence of it behind a scrollbar — the field held the most
              // useful text on the card and displayed the least.
              rows={Math.min(8, Math.max(2, notes.split("\n").length, Math.ceil(notes.length / 110)))}
              placeholder="triage notes…"
              className="flex-1 text-xs rounded border border-line dark:border-slate-700 bg-subtle dark:bg-slate-800/70 px-2 py-1 text-content dark:text-mortar-200"
            />
            <button
              type="button"
              onClick={() => onUpdate({ admin_notes: notes })}
              className="text-xs px-2 py-1 rounded bg-cobble-600 hover:bg-cobble-700 text-white"
            >
              save note
            </button>
          </div>
          {f.reachable === false ? (
            // Nobody to answer: a sandbox guest has no account and no address
            // (#4645). Saying so beats a reply box that sends into a void.
            <p data-testid="no-reply-possible" className="border-t border-line/60 dark:border-slate-800 pt-2 text-xs text-muted dark:text-mortar-300">
              <span className="rounded bg-ember-100 dark:bg-ember-900/40 px-1.5 py-0.5 font-medium text-ember-700 dark:text-ember-200">no reply possible</span>{" "}
              {f.unreachable_reason ?? "no one to reply to"}: nobody to answer, so replies stay internal.
            </p>
          ) : (
            <>
          {/* Close the loop with the reporter — sends them an in-app notification
              ("we fixed it" / "we're looking into it"). Empty reply = a default
              keyed off the current status. */}
          <div className="flex items-end gap-2 border-t border-line/60 dark:border-slate-800 pt-2">
            <input
              value={reply}
              onChange={(e) => setReply(e.target.value)}
              placeholder={`reply to ${f.user_name || f.user_email || f.origin_ref?.username || "the reporter"} ${f.origin === "discord" ? "(in Discord thread)" : "(in-app)"}…`}
              className="flex-1 text-xs rounded border border-line dark:border-slate-700 bg-subtle dark:bg-slate-800/70 px-2 py-1 text-content dark:text-mortar-200"
            />
            <button
              type="button"
              onClick={() => {
                onUpdate({ notify_reporter: true, reply_message: reply.trim() || undefined, status: f.status });
                setReply("");
              }}
              className="text-xs px-2 py-1 rounded bg-violet-600 hover:bg-violet-700 text-white whitespace-nowrap"
              title="Send the reporter an in-app notification. Uses your reply, or a default based on the current status."
            >
              notify reporter
            </button>
          </div>
            </>
          )}
          {deliveryLine && (
            <p
              className={
                "font-mono text-[10px] " +
                (deliveryFault ? "text-ember-600 dark:text-ember-200" : "text-muted dark:text-mortar-300")
              }
              title="What happened to the last reply we sent, per channel"
            >
              last reply: {deliveryLine}
            </p>
          )}
          {/* Public "what we fixed" note — third-person; posted to the Discord feedback
              channel when you set status → resolved. Not sent to the reporter. */}
          <input
            value={publicSummary}
            onChange={(e) => setPublicSummary(e.target.value)}
            placeholder="what we fixed (third-person - posts to Discord on resolve)…"
            className="w-full text-xs rounded border border-line dark:border-slate-700 bg-subtle dark:bg-slate-800/70 px-2 py-1 text-content dark:text-mortar-200"
          />
        </>
      )}
    </li>
  );
}
