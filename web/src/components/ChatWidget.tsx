// Floating AI chat — bottom-right launcher → RIGHT SIDEBAR. Agentic: the
// assistant chats AND can DO things — it proposes a create/action the user
// CONFIRMS before it runs (core-ai /chat → proposal → /chat/execute). Assistant
// messages render markdown; the input auto-grows. Portals to <body> so the
// header's backdrop-blur can't trap its position:fixed (CLAUDE.md modal note).

import { errorSentence } from "@cobblr/platform-web";
import { AFTER_A_FAILED_TURN, AFTER_NOTHING_CHANGED, undoAsk, undoTarget, undoneSaid } from "../lib/undo-target";
import { aiAvailabilityKeys } from "../lib/ai-availability-keys";
import { mayRead } from "../lib/acting-role";
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { MarkdownText, browserOffline, raisePersonalDocument, usePasteImage } from "@cobblr/platform-web";
import { panelArrived, panelLeft, type OpenChatDetail } from "../lib/open-chat-buffer";
import { appliedCards } from "../lib/applied-cards";
import { linkifyMarkdown, mergeRefs, refsOfResponse, refOfProposal, refsLeftUnnamed, type ChatEntityRef } from "../lib/entity-chips";
import { ChatRefChip, ChatRefName, PermanentTag } from "./ChatRefChip";
import { PlanNote } from "./PlanNote";
import { ProposalValues } from "./ProposalValues";
import { withoutValue } from "../lib/proposal-values";
import { PlanSections, sectionsLeft, type SectionRuns } from "./PlanSections";
import { historyToSend } from "../lib/chat-store";
import { useStoredConversation } from "../lib/use-stored-conversation";
import { basicFailureReply, tooLongForBasics } from "../lib/basic-send";
import { personalCommandRequestsToRecover, recoverCommandMessages } from "../lib/command-run-recovery";
import { personalChatKey } from "../lib/personal-chat-store";
import { useAuth } from "../auth/AuthContext";
import { applyOfferStates, offerIdsToRefresh, offerOutcomeWords, type OfferOutcome } from "../lib/offer-sync";
import { commandOrigin } from "../lib/command-origin";
import { growToContent } from "../lib/useAutoGrowTextarea";
import { PlanLines } from "./PlanLines";
import { PlanSteps } from "./PlanSteps";
import { ScriptPlanLines, ScriptPlanOutcome, type UndoneLine } from "./ScriptPlanCard";
import { linesLeft, planExpired, planSaid, scriptPlanOf, toggled } from "../lib/script-plan-card";
import type { LineOutcome } from "@cobblr/platform-contract/script-plan";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Send, Check, Eye, PencilLine, Trash2, Wand2, Cpu, ChevronDown, Bookmark } from "lucide-react";
import { SaveAnswerSheet, type SavedAnswer } from "./SaveAnswerSheet";
import { createPortal } from "react-dom";
import { api, ApiError, type AiChatProposal, type AiChatResponse, type BasicCommandOffer, type CommandRunResult, type BundleValidationPreview, type ChatModelMenu, type ChatModelOption, type ChatPrefsInput } from "../lib/api";
import { readSse } from "../lib/sse";
import { Cobb, CobbBust, COBB_POSES, type CobbPose } from "./Cobb";
import { useNavigate } from "react-router-dom";
import { useActiveOrg } from "../auth/ActiveOrgContext";
import { getChatPageContext, getChatSelection, clearChatSelection, useChatSelection } from "../lib/chat-context";
import { useSelectionCapture } from "../lib/use-selection-capture";
import { localAnswerFor } from "../lib/local-answers";
import { runNavRowCommand } from "../lib/nav-row-command";
import { useNavModules } from "./useNavModules";
import { foldLive, foldStep, settledSteps, type TurnStep } from "../lib/chat-progress";
import { TurnSteps } from "./TurnSteps";
import { RunSteps } from "./RunSteps";
import {
  caretOnFirstLine,
  caretOnLastLine,
  emptyHistory,
  loadHistory,
  recallNewer,
  recallOlder,
  remember,
  saveHistory,
  stopBrowsing,
  type HistoryState,
} from "../lib/input-history";
import { useDetailRoute, useListRoute } from "../lib/useDetailRoute";
import { useAiStatus, AiOffNotice, aiStatusLine } from "./AiStatusNotice";
import { RailTabContent, useRailTab } from "./SideRail";
import { ContextChip, PopoverLayer, useEscapeToClose, useMenuFocus, useCloseOnPageScroll } from "@cobblr/platform-web";
import { ServiceJobCard } from "./ServiceJobCard";

import { countOf } from "@cobblr/platform-contract/plural";
import { fileAttachment, type ReceiptReadResult } from "../lib/attachment-said";

// Chat history is cached per-workspace in localStorage so a page refresh doesn't
// wipe the conversation: every message as it was shown, cards and their state
// included, minus what web/src/lib/chat-store.ts names as moment-to-moment
// (a running build's poll). Capped so it can't grow unbounded.

const CHAT_STORE_MAX = 100;

interface Msg {
  commandRunId?: string;
  commandPending?: boolean;
  commandRequest?: CommandRunResult["pendingRequest"];
  role: "user" | "assistant";
  content: string;
  /** The turn failed, and this is why: kept in the conversation (#8738). */
  failed?: boolean;
  /** What was in context when this was SENT. A message reads differently once
   *  you have scrolled back to it — "tell me about these" is meaningless
   *  without the two racks it came with — so the message keeps its own copy
   *  rather than borrowing whatever the composer holds now. */
  sentWith?: { label: string; kind?: string; ids?: string[]; text?: string };
  proposal?: AiChatProposal; // assistant proposed a write — needs confirm
  /** What the turn did, kept under its answer: each step and how it went. */
  steps?: TurnStep[];
  /** The ways out of a step that did not happen, one button each (#5067). */
  ways?: Array<{ label: string; proposal: AiChatProposal }>;
  /** The offer this card is, as the server keeps it (core_ai_offers): Confirm
   *  runs the kept plan, and a reload redraws the card from it. */
  offerId?: string;
  /** What became of the offer, when it was answered (offer-sync.ts). */
  offerState?: OfferOutcome;
  /** Lines of a script's plan the person has taken out. */
  leaveOut?: number[];
  /** What the Undo of one line of a script's plan answered, by line. */
  linesUndone?: Record<number, UndoneLine>;
  /** A service job Cobb started; its card follows it and holds its confirm. */
  serviceJob?: { id: string; capability?: string };
  buildPreview?: BundleValidationPreview; // build-proposal: what applying enables/adds
  buildSeedCount?: number; // build-proposal: starter records apply will create
  building?: boolean; // a whole-workspace build is running in the background (poll)
  buildDraftId?: string; // matches the polled draft (stable across new messages)
  resolved?: boolean; // proposal confirmed or cancelled
  ledgerId?: string; // an EXECUTED write's change-ledger row — the Undo handle
  /** A bulk write made many rows. One card, one Undo, every handle pressed. */
  ledgerIds?: string[];
  /** The instruction those rows came from. Undoing names THIS, so the server
   *  puts the whole thing back in one request instead of the client posting
   *  sixty ids it happens to be holding. */
  undoTurnId?: string;
  /** An undo that stopped short, and the instruction it stopped short of.
   *  Offering the rest is a second press by a person who has been told what is
   *  in the way — the undo itself never decides to go through. */
  offerForceTurnId?: string;
  offerForceCount?: number;
  undoable?: boolean;
  undone?: boolean; // this write was undone from the chat
  /** What the undo DID, shown where its button was. An undo is a reply to a
   *  press, not a new thing said: appending it as its own bubble pushed the
   *  card off screen and left the reader matching sentences to buttons. */
  undoResult?: string;
  undoOk?: boolean;
  /** The learned command this result message came from, kept so a later
   *  "do that again" can name it (see the prior sent with answerBasic). */
  ranCommand?: { id: string; message: string; page_kind?: string };
  entityKind?: string; // an executed CREATE's entity — powers a "View it" link
  entityId?: string;
  /** A learned command that fits what was typed, offered for confirmation. The
   *  message rides along because the SERVER re-binds it: the browser never
   *  sends the operations, only what the user said. */
  command?: NonNullable<AiChatResponse["command"]>;
  /** Which of several look-alikes: one tap answers, by re-asking with the
   *  record named (the sentence rides with the choice). */
  choices?: NonNullable<AiChatResponse["choices"]>;
  /** Which parts of a plan with several destinations have run, by section
   *  key, with what each came back with (its sentence, its Undo handles).
   *  Kept with the conversation, so a reload shows the same half-done card. */
  sections?: SectionRuns;
  /** The records this message names. Each name renders as a chip that opens
   *  the record (web/src/lib/entity-chips.ts). */
  refs?: ChatEntityRef[];
  /** Where the change put things: the card offers to go there. */
  destination?: { kind: string; label: string };
  /** Where Save put this answer (Patterns, the Knowledge Base). */
  savedTo?: SavedAnswer;
}

/** An answer worth offering to save: something Cobb said at length, not a
 *  card about a change, a question back, or a one-line reply. */
function saveable(m: Msg): boolean {
  if (m.role !== "assistant" || m.proposal || m.command || m.choices || m.entityKind || m.ledgerId || m.ledgerIds || m.building || m.serviceJob) return false;
  const t = m.content.trim();
  return t.length >= 120 && !/^[✓✗]/.test(t);
}

const kindLabel = (id: string) => id.split(":")[1] ?? id;

/** The write-mode chip: Ask (quiet default) → Auto (bold — changes apply
 *  immediately, all undoable) → Off (amber). Click cycles. */
function WriteModeChip({ mode, onCycle }: { mode: "off" | "ask" | "auto"; onCycle: () => void }) {
  const looks = {
    ask: {
      label: "Changes: ask",
      cls: "border-line dark:border-slate-600 text-muted dark:text-slate-400 hover:border-cobble-400",
      title:
        "Cobb proposes creates/updates/deletes/actions and each needs your Confirm. Click for Auto (apply immediately, undoable).",
    },
    auto: {
      label: "Changes: auto",
      cls: "border-cobble-500 bg-cobble-600 text-white",
      title:
        "Record changes apply IMMEDIATELY: every one is tracked and undoable (actions still ask; they can be irreversible). Click for Off.",
    },
    off: {
      label: "Changes: off",
      cls: "border-amber-400 dark:border-amber-600 bg-amber-50 dark:bg-amber-950/30 text-amber-700 dark:text-amber-400",
      title: "Cobb won't propose or make any changes. Click for Ask.",
    },
  }[mode];
  return (
    <button
      type="button"
      onClick={onCycle}
      title={looks.title}
      className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] transition ${looks.cls}`}
    >
      <PencilLine size={11} />
      {looks.label}
    </button>
  );
}

/** The model pill: which AI answers THIS chat, switched from a dropdown.
 *
 *  Sits third, after the two consent chips, because it is the same shape of
 *  decision (mine, for this chat, right where it acts) and because the owner
 *  asked for exactly this: switch between the models and providers already
 *  configured, quickly, without a trip to the AI page. The menu is what the
 *  workspace has plus what has been shared in and approved; each provider's
 *  own short list, with what a model costs written next to it, since on a free
 *  tier the choice between Flash and Flash Lite is a quota decision. */
export function ModelChip({
  menu,
  onPick,
  onRetry,
  busy,
}: {
  menu: ChatModelMenu | undefined;
  onPick: (choice: ChatModelOption["choice"] | null) => void;
  /** Ask the connections again, past the minute their answer is kept. */
  onRetry: () => void;
  busy: boolean;
}) {
  const [open, setOpen] = useState(false);
  const btn = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const [at, setAt] = useState<{ top: number; right: number } | null>(null);
  // The menu is PORTALED to the body and positioned from the button's rect.
  // Inside the panel it was clipped: the panel sits at the right edge of the
  // screen and scrolls, so an absolutely-positioned menu opening leftward from
  // the last chip ran off-screen and under the scroll container. Fixed
  // position, right edge on the button's right edge, closes on any scroll.
  useEffect(() => {
    if (!open) return;
    const place = () => {
      const r = btn.current?.getBoundingClientRect();
      if (r) setAt({ top: r.bottom + 4, right: Math.max(8, window.innerWidth - r.right) });
    };
    place();
    const close = (e: Event) => {
      if (e.type === "mousedown" && btn.current?.contains(e.target as Node)) return;
      if (e.type === "mousedown" && (e.target as HTMLElement | null)?.closest?.("[data-model-menu]")) return;
      setOpen(false);
    };
    document.addEventListener("mousedown", close);
    window.addEventListener("resize", place);
    return () => {
      document.removeEventListener("mousedown", close);
      window.removeEventListener("resize", place);
    };
  }, [open]);
  useCloseOnPageScroll(open, () => setOpen(false));
  // Focus goes INTO the menu when it opens. The pill sits in the Ask Cobb
  // panel, which is escape-exempt, so an Esc pressed with focus still on the
  // pill would never reach the menu.
  const shown = open && !!at;
  useEffect(() => {
    if (shown) menuRef.current?.focus({ preventScroll: true });
  }, [shown]);
  useMenuFocus(open, menuRef);
  useEscapeToClose(open, menuRef, () => {
    setOpen(false);
    btn.current?.focus();
  });
  const options = menu?.groups.flatMap((g) => g.options) ?? [];
  // Nothing to choose between is not a pill: one model in one place is not a
  // decision, and a chip that opens on nothing reads as broken.
  const unlisted = menu?.groups.some((g) => g.unlisted) ?? false;
  if (!menu || (options.length < 2 && !unlisted)) return null;
  const current = menu.current;
  // At rest the pill shows the SHORT form - "Flash Lite", not "Gemini Flash
  // Lite" - because it shares one row with two other chips and must never
  // push itself onto a second. The family name is the menu's job.
  const label = current ? current.short : menu.defaultShort;
  const title = current
    ? `This chat is answered by ${current.label}${current.note ? ` (${current.note})` : ""}. Click to switch.`
    : `This chat uses the workspace default${menu.defaultLabel ? `, ${menu.defaultLabel}` : ""}. Click to switch.`;
  return (
    <>
      {/* COLOUR-NOT-STATE: the pill names the model it answers with; the fill only says it is not the default. */}
      <button
        ref={btn}
        type="button"
        onClick={() => setOpen((o) => !o)}
        disabled={busy}
        title={title}
        aria-haspopup="menu"
        aria-expanded={open}
        className={
          "inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] transition disabled:opacity-50 min-w-0 shrink " +
          (current
            ? "border-cobble-500 bg-cobble-600 text-white"
            : "border-line dark:border-slate-600 text-muted dark:text-slate-400 hover:border-cobble-400")
        }
      >
        <Cpu size={11} className="shrink-0" />
        <span className="truncate max-w-[6.5rem]">{label}</span>
        <ChevronDown size={11} className="shrink-0" />
      </button>
      {open &&
        at &&
        createPortal(
          <PopoverLayer
            ref={menuRef}
            tabIndex={-1}
            data-model-menu
            role="menu"
            style={{ top: at.top, right: at.right }}
            className="z-[70] min-w-[15rem] max-w-[min(20rem,calc(100vw-1rem))] outline-none rounded-lg border border-line dark:border-slate-700 bg-white dark:bg-slate-900 shadow-lg py-1 text-[12px]"
          >
            {menu.groups.map((g) => (
              <div key={g.key} className="py-1">
                <div className="px-3 pb-0.5 text-[10px] uppercase tracking-wide text-faint">
                  {g.heading}
                  {g.owner === "you" ? " · yours" : g.owner === "shared" ? " · shared with this workspace" : ""}
                </div>
                {g.options.map((o) => {
                  const on = current?.key === o.key;
                  return (
                    <button
                      key={o.key}
                      type="button"
                      role="menuitemradio"
                      aria-checked={on}
                      onClick={() => {
                        setOpen(false);
                        onPick(o.choice);
                      }}
                      className={
                        "w-full text-left px-3 py-1.5 flex items-start justify-between gap-3 hover:bg-subtle dark:hover:bg-slate-800 " +
                        (on ? "text-content dark:text-mortar-100 font-medium" : "text-muted dark:text-slate-300")
                      }
                    >
                      {/* The name whole on its own line, what it is under it:
                          "Sonnet (newest)" and "Sonnet 5.5" must read apart at
                          a glance, and a description cut the names short. */}
                      <span className="min-w-0">
                        <span className="block break-words" data-model-name>{o.label}</span>
                        {o.note && <span className="block text-[10px] font-normal text-faint" data-model-note>{o.note}</span>}
                      </span>
                      {on && <span className="shrink-0 text-[10px] text-faint">✓</span>}
                    </button>
                  );
                })}
                {g.unlisted && (
                  <div className="px-3 py-1.5 text-[11px] text-muted dark:text-slate-400" title={g.unlisted.error} data-model-unlisted>
                    Couldn't list models ·{" "}
                    <button
                      type="button"
                      onClick={onRetry}
                      className="underline hover:text-content dark:hover:text-mortar-100"
                    >
                      Retry
                    </button>
                  </div>
                )}
              </div>
            ))}
            {current && (
              <div className="border-t border-line dark:border-slate-700 mt-1 pt-1">
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setOpen(false);
                    onPick(null);
                  }}
                  className="w-full text-left px-3 py-1.5 text-muted dark:text-slate-300 hover:bg-subtle dark:hover:bg-slate-800"
                >
                  Back to the workspace default{menu.defaultLabel ? ` (${menu.defaultLabel})` : ""}
                </button>
              </div>
            )}
          </PopoverLayer>,
          document.body,
        )}
    </>
  );
}

/** One consent toggle chip. `on` styling stays quiet; `off` goes amber so a
 *  disabled capability is visibly non-default. */
function ConsentToggle({
  on,
  onToggle,
  icon,
  label,
  title,
}: {
  on: boolean;
  onToggle: () => void;
  icon: React.ReactNode;
  label: string;
  title: string;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      onClick={onToggle}
      title={title}
      className={
        "inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] transition " +
        (on
          ? "border-line dark:border-slate-600 text-muted dark:text-slate-400 hover:border-cobble-400"
          : "border-amber-400 dark:border-amber-600 bg-amber-50 dark:bg-amber-950/30 text-amber-700 dark:text-amber-400")
      }
    >
      {icon}
      {label}
      <span
        className={
          "ml-0.5 inline-block h-3 w-6 rounded-full relative transition-colors " +
          (on ? "bg-cobble-600" : "bg-slate-300 dark:bg-slate-600")
        }
      >
        <span
          className={
            "absolute top-[1px] h-2.5 w-2.5 rounded-full bg-white transition-all " +
            (on ? "left-[13px]" : "left-[1px]")
          }
        />
      </span>
    </button>
  );
}

/** The conversation panel. Mounted ONCE (AppLayout), not per launcher: it stays
 *  mounted while closed so the conversation survives close/reopen, and being
 *  the only instance is what guarantees one conversation, one portal, one
 *  prefs fetch, one cobblr:open-chat listener. `open`/`setOpen` are lifted to
 *  AppLayout so the main content can shift left when the panel opens. */
export function ChatPanel({ open: railOpen, setOpen }: { open: boolean; setOpen: (v: boolean) => void }) {
  // Registers Cobb as a rail tab and reports whether he is the one SHOWING.
  // Everything below gates on `open` meaning "this tab is visible" — the rail
  // being open on a different tab must not leave Cobb polling, subscribing or
  // capturing selection in the background.
  const { active: open } = useRailTab({
    id: "cobb",
    label: "Cobb",
    icon: <CobbBust size={18} title="" />,
    order: 0,
  });
  void railOpen;
  const { activeSlug } = useActiveOrg();
  const me = useAuth().user?.id ?? null;
  const nav = useNavModules(activeSlug);
  const navigate = useNavigate();
  const detailRoute = useDetailRoute(activeSlug ?? "");
  const listRoute = useListRoute(activeSlug ?? "");
  // Save on an answer: which message is being saved, and whether this
  // workspace has a Patterns collection to offer.
  const [savingIdx, setSavingIdx] = useState<number | null>(null);
  const projectInstances = useQuery({
    queryKey: ["instances", activeSlug, "projects"],
    queryFn: () => api.listInstances(activeSlug ?? "", "projects"),
    enabled: !!activeSlug && savingIdx !== null,
    staleTime: 60_000,
  });
  const hasPatterns = (projectInstances.data?.items ?? []).some((x) => x.instance_name === "designs");
  // Leaving through a chip closes the panel first; the record's page is the
  // destination, not a page behind the panel.
  const goTo = useCallback(
    (to: string) => {
      setOpen(false);
      navigate(to);
    },
    [navigate, setOpen],
  );
  // The chip a named record renders as. Built once per workspace: a new
  // components object per render would remount every chip on every keystroke.
  const mdComponents = useMemo(
    () => ({
      a: (props: React.AnchorHTMLAttributes<HTMLAnchorElement>) => (
        <ChatRefChip
          {...props}
          slug={activeSlug ?? ""}
          onGo={(to) => {
            setOpen(false);
            navigate(to);
          }}
        />
      ),
    }),
    [activeSlug, navigate, setOpen],
  );
  const aiStatus = useAiStatus();
  const aiOff = !!aiStatus && !aiStatus.available;
  // Tool consent (per-user, per-workspace, enforced server-side): may Cobb read
  // your records into prompts / propose changes? Only fetched when the panel is
  // open and AI is on. Optimistic toggle.
  const qc = useQueryClient();
  const prefsQ = useQuery({
    queryKey: aiAvailabilityKeys.chatPrefs(activeSlug),
    queryFn: () => api.aiChatPrefs(activeSlug),
    enabled: open && !!activeSlug && !aiOff,
    staleTime: 60_000,
  });
  const prefs = prefsQ.data ?? { read_tools: true, write_mode: "ask" as const };
  const modelsQ = useQuery({
    queryKey: aiAvailabilityKeys.chatModels(activeSlug),
    queryFn: () => api.aiChatModels(activeSlug),
    enabled: !!activeSlug && mayRead(`/orgs/${activeSlug}/modules/core-ai/chat/models`),
    staleTime: 60_000,
  });
  const setPrefs = useMutation({
    mutationFn: (p: ChatPrefsInput) => api.aiChatSetPrefs(activeSlug, p),
    onMutate: (p) => qc.setQueryData(aiAvailabilityKeys.chatPrefs(activeSlug), p),
    onError: () => void qc.invalidateQueries({ queryKey: aiAvailabilityKeys.chatPrefs(activeSlug) }),
  });
  const undoMut = useMutation({
    mutationFn: (writeId: string) => api.aiChatUndo(activeSlug, writeId),
  });
  // Kept on this device for the first paint, and server-side so another tab
  // or device opens on the same conversation.
  const conversationRemote = useMemo(
    () =>
      activeSlug
        ? {
            read: async () => (await api.aiChatConversation(activeSlug)).conversation,
            write: async (msgs: unknown[], owner: string, expectedAt: string | null) => (await api.aiChatSaveConversation(activeSlug, msgs, owner, expectedAt)).updated_at,
          }
        : undefined,
    [activeSlug],
  );
  const [messages, setMessages, clearStoredConversation, conversationNotice] = useStoredConversation<Msg>(me, activeSlug, CHAT_STORE_MAX, conversationRemote);
  // The cards are the offers the server keeps: whenever the set of offers the
  // conversation names changes (a load, a reload, another tab's turn), they
  // are read back and redrawn as they now stand.
  const offerKey = offerIdsToRefresh(messages).join(",");
  const refreshedKey = useRef("");
  useEffect(() => {
    if (!offerKey || offerKey === refreshedKey.current) return;
    refreshedKey.current = offerKey;
    void refreshOffers(offerKey.split(","));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [offerKey]);
  // Always-current view for code that runs outside the render (the mount
  // effect that resubscribes to an open turn).
  const messagesRef = useRef<Msg[]>([]);
  messagesRef.current = messages;


  const [input, setInput] = useState("");
  const [documentFile, setDocumentFile] = useState<File | null>(null);
  const documentInput = useRef<HTMLInputElement>(null);
  const composer = useRef<HTMLDivElement>(null);
  const documentGeneration = useRef(0);
  useEffect(() => { documentGeneration.current++; setDocumentFile(null); }, [activeSlug, open]);
  // Deep-link seam: any surface can open the chat with GUIDANCE
  // (window.dispatchEvent(new CustomEvent("cobblr:open-chat", {detail:{seed|prefill|opener}}))).
  //   seed    — a PLACEHOLDER (ghost text saying what this conversation is for).
  //   prefill — a ready-to-go STARTER typed into the box for you, editable (legacy).
  //   opener  — a Cobb GREETING (an assistant turn) framing the screen you came
  //             from, what a modal's "Ask Cobb" button sends now. Preferred over
  //             prefill: it puts the words in Cobb's mouth, not the user's.
  // seed only shows while empty; prefill never clobbers text you've already typed.
  const [seedPlaceholder, setSeedPlaceholder] = useState<string | null>(null);
  // Opening the chat FOR something (a row's Cobb button, a modal, a deep-link)
  // used to park the prior turns behind an "↑ Earlier" divider, with a 70dvh
  // spacer under it, and scroll the divider to the top. Three separate things
  // moved the view for a person who had only pressed a button beside a rack.
  //
  // What they pressed says all of it already: the chip above the box reads
  // "About: Rack 12". So the context is a property of the NEXT message, shown
  // where the next message is typed, and the conversation stays exactly where
  // it was.
  useEffect(() => {
    const apply = (d: OpenChatDetail) => {
      setOpen(true);
      if (d.seed) setSeedPlaceholder(d.seed);
      if (d.prefill) setInput((cur) => (cur.trim() ? cur : d.prefill!));
      // A Cobb OPENER: a canned greeting that frames the screen you came from,
      // added as an assistant turn. It tells you what Cobb can do here AND
      // grounds the model for your reply (it's part of the chat context).
      if (d.opener) setMessages((cur) => [...cur, { role: "assistant", content: d.opener! }]);
    };
    const onOpen = (e: Event) => apply((e as CustomEvent<OpenChatDetail>).detail ?? {});
    window.addEventListener("cobblr:open-chat", onOpen);
    // A request made before this panel's code arrived (open-chat-buffer.ts).
    const early = panelArrived();
    if (early) apply(early);
    return () => {
      window.removeEventListener("cobblr:open-chat", onOpen);
      panelLeft();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!open || !me || !activeSlug || busy) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout>;
    const recover = async () => {
      try {
        const { items } = await api.commandRuns(activeSlug);
        if (cancelled) return;
        for (const missing of personalCommandRequestsToRecover(me, activeSlug, items)) {
          const run = await api.recoverCommandRun(activeSlug, missing);
          if (cancelled) return;
          if (run) items.push(run);
        }
        if (items.length) {
          if (recoverCommandMessages(messagesRef.current, items) !== messagesRef.current && items.some((run) => run.status === "done")) workspaceChanged();
          setMessages((current) => recoverCommandMessages(current, items));
        }
      } catch {
        // quiet: the server keeps undelivered results until this conversation can be saved
      } finally {
        if (!cancelled) timer = setTimeout(() => void recover(), 2000);
      }
    };
    void recover();
    return () => { cancelled = true; clearTimeout(timer); };
  }, [open, me, activeSlug, busy]);

  usePasteImage(composer, { enabled: open && !busy, accept: "application/pdf,image/*", onFiles: ([file]) => { if (file) setDocumentFile(file); } });
  const [error, setError] = useState<string | null>(null);
  // DEV ONLY — which Cobb pose this panel draws. Cobb normally only reaches
  // `working`/`tada` by way of a real AI build, so there is otherwise no way to
  // see those poses in situ (at their real size, against the real panel, in the
  // theme you're running). Clicking him in the header cycles. `import.meta.env.DEV`
  // is a literal `false` in a production build, so the control and this state's
  // only writer are eliminated there and Cobb stays `idle` for users.
  const [devPose, setDevPose] = useState<CobbPose>("idle");
  // Mirrored into STATE, for the same reason the textarea below is: the panel
  // is a portalled rail tab, so this element mounts a render LATER than the
  // messages it is meant to show. On a reload the conversation is restored
  // from storage first, the scroll effect fires against a null ref and bails,
  // and nothing changes afterwards to make it run again - so a restored
  // conversation opened scrolled to the TOP, showing the oldest thing said
  // (2026-09-10). Mirroring the element makes its arrival a dependency.
  const [scrollEl, setScrollEl] = useState<HTMLDivElement | null>(null);
  const taRef = useRef<HTMLTextAreaElement>(null);
  // Mirrored into STATE as well, so the sizing effect below re-runs the moment
  // the textarea actually attaches. A plain ref cannot do that: it mutates
  // without a render, and since the panel became a portalled rail tab the
  // element mounts a render LATER than `open` flips — so the effect fired once
  // against a null ref, bailed, and never ran again. The composer stayed one
  // row tall with its placeholder clipped (caught by an A/B screenshot, not by
  // typecheck).
  const [taEl, setTaEl] = useState<HTMLTextAreaElement | null>(null);
  const setTa = useCallback((el: HTMLTextAreaElement | null) => {
    taRef.current = el;
    setTaEl(el);
  }, []);

  // A LAYOUT effect, so a restored conversation is at the bottom before the
  // browser paints rather than jumping there afterwards. (A frame callback
  // would do neither: this file learned that with the caret, and forbids one.)

  // Auto-grow the input with its content (up to a cap), then shrink back — and
  // place the caret at the end of a message just recalled from history.
  //
  // Both belong in the SAME layout effect, and the caret cannot be deferred to
  // a requestAnimationFrame: a fast typist (or Playwright) gets a character in
  // before the frame runs, and the queued setSelectionRange then yanks the
  // caret back behind it. That produced "third thingplus more " from a recall
  // followed by typing " plus more" — the space landed last. A layout effect
  // runs synchronously with the commit that rendered the new value, so there is
  // no window to type into.
  const caretToEndRef = useRef(false);
  useLayoutEffect(() => {
    const el = taRef.current;
    if (!el) return;
    growToContent(el, 200);
    if (caretToEndRef.current) {
      caretToEndRef.current = false;
      el.setSelectionRange(el.value.length, el.value.length);
    }
  }, [input, open, taEl]);

  // ── Up/Down recall of what you sent ───────────────────────────────────────
  // Its own store, not the conversation cache: clearing the chat clears what
  // was SAID and should not also forget what you TYPED, the same way a shell's
  // history outlives `clear`.
  const [history, setHistory] = useState<HistoryState>(emptyHistory);
  useEffect(() => {
    setHistory({ entries: loadHistory(me, activeSlug), index: null, draft: "" });
  }, [me, activeSlug]);

  /** Put the caret at the end of a recalled message, as a shell does — you are
   *  almost always about to add to it or resend it, never to edit its start.
   *  The move itself happens in the layout effect above; see the race there. */
  function showRecalled(value: string) {
    caretToEndRef.current = true;
    setInput(value);
  }

  // ── Per-workspace history cache (survives a page refresh): useStoredConversation ──

  /** Cobb changed the workspace: tell the app, and make the screens behind the
   *  panel actually show it.
   *
   *  Dispatching the event alone was not enough — one component listens to it,
   *  and every list on screen is a cached query that has no idea anything
   *  happened. So a rack whose duplicate shelves Cobb had just deleted still
   *  showed them, which reads as "it did not work" and is worse than the
   *  original problem. Invalidating refetches only what is on screen. */
  function workspaceChanged() {
    window.dispatchEvent(new CustomEvent("cobblr:workspace-changed", { detail: { via: "cobb" } }));
    void qc.invalidateQueries();
  }

  function clearChat() {
    clearStoredConversation();
    setError(null);
    // A new conversation starts on nothing in particular. (Sending does NOT do
    // this — the context belongs to the conversation, not to one message.)
    clearChatSelection();
  }

  /** Turn one chat response into messages. Shared by the legacy blocking
   *  path and the persisted-turn path, so a reply renders identically
   *  however it arrived. */
  function applyResponse(next: Msg[], r: AiChatResponse, turnSteps: TurnStep[] = []) {
    if (r.type === "build-proposal" && r.building && r.draft_id) {
      // The build runs async (~150s). Show a "designing…" message and poll
      // the draft until it's ready, then swap in the preview + confirm.
      const draftId = r.draft_id;
      setMessages([
        ...next,
        { role: "assistant", content: r.summary ?? "Designing your workspace…", building: true, buildDraftId: draftId },
      ]);
      void pollBuild(draftId);
    } else {
      // AUTO mode: writes already applied this turn — one "✓ done" card each,
      // with an Undo where the ledger says it's reversible.
      if ((r.applied ?? []).length > 0) {
        workspaceChanged();
      }
      // Tier-1.5 escort: Cobb walks the user to a screen he cannot operate
      // (members, tokens, backup, …). Navigation only — the page reads any
      // prefill.* params, and the page's own submit stays the user's. The
      // chat panel is docked, so the conversation survives the move. If the
      // model asked for several, the last one wins (one screen at a time).
      // Each service job Cobb started this turn is its own card, after
      // whatever the turn said.
      const jobCards: Msg[] = (r.service_jobs ?? []).map((j) => ({ role: "assistant" as const, content: "", serviceJob: { id: j.job_id, capability: j.capability } }));
      if (jobCards.length) queueMicrotask(() => setMessages((prev) => [...prev, ...jobCards]));
      const escortTo = (r.escorts ?? []).at(-1);
      if (escortTo?.path?.startsWith("/")) navigate(escortTo.path);
      // One card per turn when it changed more than one thing, with a single
      // "Undo all N". See web/src/lib/applied-cards.ts for why.
      const doneCards: Msg[] = appliedCards(r.applied ?? [], turnIdRef.current);
      // What the turn named: the records it changed and the ones it proposes
      // to. Every message of the reply gets the same set, so a name Cobb wrote
      // in his prose is a chip too, not only the card's.
      const refs = refsOfResponse(r);
      const named = (m: Msg): Msg => (refs.length ? { ...m, refs } : m);
      // The turn's steps stay under its words, and each step that did not
      // happen comes back as its own card with Retry (#5067).
      const withSteps = (m: Msg): Msg => (turnSteps.length ? { ...m, steps: turnSteps } : m);
      // No chips on these: the list a turn made is not what a failed step is
      // about, and "Mugs" beside "Filing into Cups" reads as where it goes.
      const retryCards: Msg[] = (r.failed ?? [])
        .filter((f) => f.ways?.length)
        .map((f) => ({ role: "assistant" as const, content: `What next for “${f.step}”?`, ways: f.ways }));
      // The plan the workspace worked out in code rides as a Do-it card, right
      // after Cobb's sentence and before anything the model added: it is the
      // answer to that part of the message, whatever the model made of it.
      const planCard = r.command ? [named({ role: "assistant" as const, content: "", command: r.command })] : [];
      if (r.type === "proposal" && r.proposal) {
        setMessages([
          ...next,
          ...doneCards.map(named),
          // The loop may say something useful before proposing ("found 3 skeins
          // that match — want me to add the pattern?"): keep that text.
          ...(r.text ? [withSteps(named({ role: "assistant" as const, content: r.text }))] : []),
          ...planCard,
          named({ role: "assistant", content: r.summary ?? "I can do that. Confirm?", proposal: r.proposal, ...(r.offer_id ? { offerId: r.offer_id } : {}), ...(!r.text && turnSteps.length ? { steps: turnSteps } : {}) }),
        ]);
      } else if (r.type === "proposals" && r.items?.length) {
        // Several writes from one turn — one confirmable card each, so the user
        // approves or skips them individually.
        setMessages([
          ...next,
          ...doneCards.map(named),
          ...(r.text ? [withSteps(named({ role: "assistant" as const, content: r.text }))] : []),
          ...planCard,
          ...r.items.map((it) =>
            named({
              role: "assistant" as const,
              content: it.summary,
              proposal: it.proposal,
              ...(it.offer_id ? { offerId: it.offer_id } : {}),
            }),
          ),
        ]);
      } else {
        setMessages([
          ...next,
          ...doneCards.map(named),
          withSteps((r.failed?.length ? (m: Msg) => m : named)({ role: "assistant", content: r.text?.trim() || (r.command ? "Here is what I can do." : "I didn't manage an answer for that. Try asking again, or in a different way."), ...(r.choices?.length ? { choices: r.choices } : {}) })),
          ...retryCards,
          ...(r.command ? [named({ role: "assistant" as const, content: "", command: r.command })] : []),
        ]);
      }
    }
  }

  /** Run a learned command the user just confirmed. The server binds the
   *  message against the stored pattern and writes through the same ledger an
   *  AI write uses, so it is recorded and undoable in the usual way. */
  // One part of a plan with several destinations. Only that part's
  // operations run (the server re-computes the plan and takes the section by
  // key), and the card morphs in place: the run's own sentence, past tense,
  // where the button was, with its own Undo. Nothing is appended.
  const [runningSection, setRunningSection] = useState<{ idx: number; key: string } | null>(null);
  const [undoingSection, setUndoingSection] = useState<{ idx: number; key: string } | null>(null);
  const patchSection = (idx: number, key: string, patch: Partial<SectionRuns[string]> | ((cur: SectionRuns[string] | undefined) => SectionRuns[string])) =>
    setMessages((prev) => {
      const copy = [...prev];
      const at = copy[idx];
      if (!at) return prev;
      const cur = at.sections?.[key];
      const next = typeof patch === "function" ? patch(cur) : { ...(cur ?? { ok: false, message: "", ledgerIds: [], undoable: false }), ...patch };
      copy[idx] = { ...at, sections: { ...(at.sections ?? {}), [key]: next } };
      return copy;
    });
  async function runSection(i: number, key: string) {
    const m = messagesRef.current[i];
    if (!m?.command || busy) return false;
    setBusy(true);
    setRunningSection({ idx: i, key });
    try {
      const out = await api.runCommand(activeSlug, m.command.id, m.command.message, getChatSelection()?.ids, key, undefined, m.command.page_kind);
      if (out.ok) workspaceChanged();
      patchSection(i, key, () => ({
        commandRunId: out.run_id,
        pending: out.pending,
        commandRequest: out.pendingRequest,
        ok: out.ok,
        message: out.message,
        ledgerIds: out.ledger_ids ?? [],
        undoable: !!out.ledger_ids?.length && out.undoable !== false,
      }));
      return out.ok;
    } catch (e) {
      patchSection(i, key, () => ({ ok: false, message: errorSentence(e, "That didn't work."), ledgerIds: [], undoable: false }));
      return false;
    } finally {
      setRunningSection(null);
      setBusy(false);
    }
  }
  /** The parts that have not run, in order, one request each, so each morphs
   *  on its own and one that fails stops nothing else. */
  async function runSectionsLeft(i: number) {
    const m = messagesRef.current[i];
    if (!m?.command?.sections) return;
    for (const s of sectionsLeft(m.command.sections, m.sections)) await runSection(i, s.key);
  }
  async function undoSection(i: number, key: string) {
    const run = messagesRef.current[i]?.sections?.[key];
    if (!run?.ok || !run.ledgerIds.length || run.undone || busy) return;
    setUndoingSection({ idx: i, key });
    try {
      const outcomes = [];
      for (const h of [...run.ledgerIds].reverse()) outcomes.push(await undoMut.mutateAsync(h));
      const ok = outcomes.filter((o) => o.ok).length;
      if (ok) workspaceChanged();
      const message = outcomes.length === 1 ? outcomes[0]!.message : ok === outcomes.length ? `Put back all ${ok}.` : `Put back ${ok} of ${outcomes.length}. ${outcomes.find((o) => !o.ok)?.message ?? ""}`;
      patchSection(i, key, { undone: ok > 0, undoResult: message, undoOk: ok > 0 });
    } catch (e) {
      patchSection(i, key, { undoResult: errorSentence(e, "Couldn't undo that."), undoOk: false });
    } finally {
      setUndoingSection(null);
    }
  }

  async function runCommand(i: number) {
    const m = messages[i];
    if (!m?.command || busy) return;
    setBusy(true);
    try {
      const out = await api.runCommand(activeSlug, m.command.id, m.command.message, getChatSelection()?.ids, undefined, undefined, m.command.page_kind);
      if (out.ok) workspaceChanged();
      setMessages((prev) => {
        const copy = [...prev];
        const at = copy[i];
        if (at) copy[i] = { ...at, resolved: true };
        return [...copy, {
          role: "assistant",
          commandRunId: out.run_id,
          commandPending: out.pending,
          commandRequest: out.pendingRequest,
          content: (out.pending ? "" : out.ok ? "✓ " : "✗ ") + out.message,
          // Kept so "do that again" and "undo" can point here later.
          ...(out.ok ? { ranCommand: { id: m.command!.id, message: m.command!.message, ...(m.command!.page_kind ? { page_kind: m.command!.page_kind } : {}) } } : {}),
          // The records it changed, as chips in the sentence that says so.
          ...(out.touched?.length ? { refs: mergeRefs(out.touched) } : {}),
          ...(out.ledger_ids?.length ? { resolved: true, ledgerIds: out.ledger_ids, undoable: out.undoable !== false, ...(out.destination ? { destination: out.destination } : {}) } : {}),
        }];
      });
    } catch (e) {
      const msg = errorSentence(e, "That didn't work.");
      setMessages((prev) => {
        const copy = [...prev];
        const at = copy[i];
        if (at) copy[i] = { ...at, resolved: true };
        return [...copy, { role: "assistant", content: `✗ ${msg}` }];
      });
    } finally {
      setBusy(false);
    }
  }

  // ── A command this workspace already knows, offered while you type ────────
  //
  // The clean split between a learned command and a real AI: the AI path is
  // untouched (enter still sends), and this appears BESIDE the sentence before
  // it is sent, so taking the free one is a choice rather than something that
  // happened to you. It works whether or not AI is connected — a workspace with
  // a model still has no reason to spend a call on something it already knows.
  const [suggestion, setSuggestion] = useState<BasicCommandOffer | null>(null);
  /** The answer to what is being typed, when the workspace can answer it
   *  itself. A read is safe to just do, so this is the answer rather than an
   *  offer to go and get it. */
  const [peek, setPeek] = useState<{ answer: string; detail?: string; from: "page" | "workspace" | "guide"; refs?: ChatEntityRef[] } | null>(null);

  // EVERYTHING that renders in the list is a reason to be at the bottom, not
  // only a message. The offer bubble and the peek bubble render after the
  // messages while a person is still typing, and with only messages watched
  // here they arrived below the fold: the workspace had the answer and the
  // panel did not show it (2026-09-11).
  useLayoutEffect(() => {
    if (!scrollEl) return;
    scrollEl.scrollTop = scrollEl.scrollHeight;
  }, [messages, busy, suggestion, peek, scrollEl]);
  // Whether this workspace has taught itself ANYTHING. Checked once, because a
  // workspace with no commands must not send a request per keystroke forever.
  const knowsCommands = useQuery({
    queryKey: ["commands-any", activeSlug],
    queryFn: () => api.listCommands(activeSlug),
    enabled: open && !!activeSlug,
    staleTime: 5 * 60_000,
  });
  const hasCommands = (knowsCommands.data?.items ?? []).some((c) => c.enabled);

  useEffect(() => {
    if (!hasCommands || !open) {
      setSuggestion(null);
      return;
    }
    const text = input.trim();
    // Short enough to be mid-word is too short to match anything meaningful,
    // and asking on every keystroke of a long message is a request per letter.
    if (text.length < 8) {
      setSuggestion(null);
      return;
    }
    let cancelled = false;
    const t = setTimeout(() => {
      void api
        .matchCommand(activeSlug, text, getChatSelection()?.ids, getChatPageContext()?.kind)
        .then((r) => {
          if (!cancelled) setSuggestion(r.command);
        })
        .catch(() => {
          if (!cancelled) setSuggestion(null);
        });
    }, 250);
    return () => {
      cancelled = true;
      clearTimeout(t);
    };
  }, [input, hasCommands, open, activeSlug]);

  // A question the workspace can answer itself, answered while it is typed.
  // Separate from the command lookup because it has nothing to do with what
  // this workspace has been taught: every workspace can count its own records.
  useEffect(() => {
    if (!open) {
      setPeek(null);
      return;
    }
    const text = input.trim();
    if (text.length < 8) {
      setPeek(null);
      return;
    }
    // The tab first. "What page am I on?" is a fact this browser is already
    // holding, so asking the server for it is one request more than the right
    // number, and asking a model is a great deal more than that.
    const local = localAnswerFor(text, getChatPageContext());
    if (local) {
      setPeek({ ...local, from: "page" });
      return;
    }
    let cancelled = false;
    const t = setTimeout(() => {
      void api
        .peekAnswer(activeSlug, text, !aiOff)
        .then((r) => {
          if (!cancelled)
            setPeek(
              r.answer
                ? {
                    answer: r.answer,
                    ...(r.detail ? { detail: r.detail } : {}),
                    from: r.from === "guide" ? "guide" : "workspace",
                    // The records the bubble names open from it, like a reply's.
                    ...(r.mentions?.length ? { refs: mergeRefs(r.mentions) } : {}),
                  }
                : null,
            );
        })
        .catch(() => {
          if (!cancelled) setPeek(null);
        });
    }, 300);
    return () => {
      cancelled = true;
      clearTimeout(t);
    };
  }, [input, open, activeSlug, aiOff]);

  /** Take the free path: run what the workspace already knows, and never ask a
   *  model. The sent message still appears in the conversation, because what
   *  you asked for is part of the history whoever ran it. */
  async function acceptSuggestion() {
    const s = suggestion;
    const text = input.trim();
    if (!s || !text || busy) return;
    setInput("");
    setSuggestion(null);
    setPeek(null);
    setHistory((h) => {
      const entries = remember(h.entries, text);
      saveHistory(me, activeSlug, entries);
      return { entries, index: null, draft: "" };
    });
    const next: Msg[] = [
      ...messages,
      { role: "user", content: text, ...(selection ? { sentWith: selection } : {}) },
    ];
    // The sentence could mean several things: the card to choose from, and
    // nothing done until one is chosen.
    if (s.pick_one) {
      setMessages([...next, { role: "assistant", content: "", command: { ...s, message: text } }]);
      return;
    }
    setMessages(next);

    setBusy(true);
    try {
      const out = await api.runCommand(activeSlug, s.id, text, getChatSelection()?.ids, undefined, undefined, s.page_kind);
      if (out.ok) workspaceChanged();
      setMessages([
        ...next,
        {
          role: "assistant",
          commandRunId: out.run_id,
          commandPending: out.pending,
          commandRequest: out.pendingRequest,
          content: (out.pending ? "" : out.ok ? "✓ " : "✗ ") + out.message,
          // The free path writes to the workspace like any other path, so it
          // owes the same undo. Without this, the ONE way of changing things
          // that never involves a model was also the only one you could not
          // take back.
          ...(out.ledger_ids?.length
            ? { resolved: true, ledgerIds: out.ledger_ids, undoable: out.undoable !== false, ...(out.destination ? { destination: out.destination } : {}) }
            : {}),
        },
      ]);
    } catch (e) {
      const msg = errorSentence(e, "That didn't work.");
      setMessages([...next, { role: "assistant", content: `✗ ${msg}` }]);
    } finally {
      setBusy(false);
    }
  }

  async function send(spoken?: string) {
    const text = (spoken ?? input).trim();
    if ((!text && !documentFile) || busy) return;
    // What the attachment became, said in the conversation before the words
    // sent with it, so Cobb answers "file that receipt" knowing it is there.
    const attached: Msg[] = [];
    if (documentFile) {
      const generation = documentGeneration.current;
      const file = documentFile;
      setBusy(true); setError(null);
      try {
        const read = await api.readPersonalDocument(activeSlug, file);
        if (generation !== documentGeneration.current) return;
        // photo-not-kept: a document sent with a chat message stays in the composer (documentFile) until it lands; a failure says so there.
        const done = await fileAttachment(file.name, read, {
          upload: () => api.uploadFile(activeSlug, file),
          scan: (id) => api.scanReceipt(activeSlug, id, { origin: "upload" }) as Promise<ReceiptReadResult>,
        });
        if (generation !== documentGeneration.current) return;
        if ("card" in done) {
          raisePersonalDocument({ orgSlug: activeSlug, read, file });
          setDocumentFile(null); setInput("");
          return;
        }
        // Anything else is not refused (#9517): the shared upload door judges
        // whether it is personal, and what it takes is read as a receipt into
        // the scan inbox. See fileAttachment.
        setDocumentFile(null);
        attached.push({ role: "assistant", content: done.said });
      } catch (error) {
        if (generation === documentGeneration.current) setError(errorSentence(error, "The document could not be read."));
        return;
      } finally { setBusy(false); }
      if (!text) {
        setMessages((prev) => [...prev, ...attached]);
        return;
      }
    }
    // Past what the no-AI path reads, say so and keep the words to shorten,
    // rather than send them to be refused (#7599).
    const tooLong = aiOff ? tooLongForBasics(text) : null;
    if (tooLong) {
      setError(tooLong);
      return;
    }
    // Offline, a message is not sent to fail: it stays in the box (kept on this
    // device, like any draft) and goes once the connection is back, even after
    // a reload (#7928). Sent offline it was lost to a connection error.
    if (browserOffline()) {
      if (spoken) setInput(text);
      markWaiting(true);
      return;
    }
    markWaiting(false);
    setInput("");
    setHistory((h) => {
      const entries = remember(h.entries, text);
      saveHistory(me, activeSlug, entries);
      return { entries, index: null, draft: "" };
    });
    setSeedPlaceholder(null);
    setError(null);
    const next: Msg[] = [
      ...messages,
      ...attached,
      { role: "user", content: text, ...(selection ? { sentWith: selection } : {}) },
    ];
    setMessages(next);

    const rows = [...nav.instanceGroups.entries()].map(([key, row]) => ({ key: key.replace(/^__navgroup__/, ""), label: row.label, members: row.members.map((m) => m.name) }));
    const collections = nav.tops.flatMap((t) => nav.instanceGroups.get(t.name)?.members ?? (t.name.startsWith("__instance__") ? [t] : []));
    const navReply = runNavRowCommand(activeSlug, text, collections, rows);
    if (navReply) {
      setMessages([...next, { role: "assistant", content: navReply }]);
      return;
    }

    // No AI provider → ask the server's basic-mode matcher (no model, no cost)
    // instead of hitting the AI chat only to render a failure. The endpoint
    // always returns a reply (its own graceful no-match nudge); the fallback
    // below only fires if the endpoint itself is unreachable.
    if (aiOff) {
      setBusy(true);
      try {
        // The prior turn, so control words can point at something: the last
        // untaken offer, the last command that ran, the last change's handles.
        const prior: import("../lib/api").BasicPrior = {};
        let choiceOpen = false;
        // The page each was offered on, kept here: the server is told only
        // which command and sentence it was.
        let offeredPage: string | undefined;
        let ranPage: string | undefined;
        for (let i = next.length - 1; i >= 0; i--) {
          const m = next[i]!;
          if (!prior.ran && m.ranCommand) {
            prior.ran = { id: m.ranCommand.id, message: m.ranCommand.message };
            ranPage = m.ranCommand.page_kind;
          }
          // "Yes" can't say which of several was meant, so a choice is not an
          // offer it takes, and it never reaches past one to an older offer.
          if (!prior.offered && m.command?.pick_one && !m.resolved) choiceOpen = true;
          if (!prior.offered && !choiceOpen && m.command && !m.resolved) {
            prior.offered = { id: m.command.id, message: m.command.message };
            offeredPage = m.command.page_kind;
          }
          if (!prior.ledger_ids && !m.undone) {
            const handles = m.ledgerIds ?? (m.ledgerId ? [m.ledgerId] : []);
            if (handles.length) prior.ledger_ids = handles;
          }
        }
        const r = await api.answerBasic(activeSlug, text, Object.keys(prior).length ? prior : undefined);
        if (r.act) {
          const act = r.act;
          // Mark what the act consumed, so the next "yes" cannot take it twice.
          const consume = (pred: (m: Msg) => boolean, patch: Partial<Msg>) =>
            setMessages((prev) => {
              const copy = [...prev];
              for (let i = copy.length - 1; i >= 0; i--) {
                if (pred(copy[i]!)) { copy[i] = { ...copy[i]!, ...patch }; break; }
              }
              return copy;
            });
          setMessages([...next, { role: "assistant", content: r.reply }]);
          if (act.kind === "run-command") {
            const page = prior.offered?.id === act.id && prior.offered.message === act.message ? offeredPage : ranPage;
            const out = await api.runCommand(activeSlug, act.id, act.message, getChatSelection()?.ids, undefined, undefined, page).catch(
              (e: unknown) => ({ run_id: undefined, pending: false, pendingRequest: undefined, ok: false, message: errorSentence(e, "That didn't work."), ledger_ids: [] as string[], undoable: false, destination: undefined as { kind: string; label: string } | undefined }),
            );
            if (out.ok) workspaceChanged();
            consume((m) => !!m.command && !m.resolved, { resolved: true });
            setMessages((prev) => [...prev, {
              role: "assistant",
              commandRunId: out.run_id,
              commandPending: out.pending,
              commandRequest: out.pendingRequest,
              content: (out.pending ? "" : out.ok ? "✓ " : "✗ ") + out.message,
              ...(out.ok ? { ranCommand: { id: act.id, message: act.message, ...(page ? { page_kind: page } : {}) } } : {}),
              ...(out.ledger_ids?.length ? { resolved: true, ledgerIds: out.ledger_ids, undoable: out.undoable !== false, ...(out.destination ? { destination: out.destination } : {}) } : {}),
            }]);
          } else if (act.kind === "undo") {
            let ok = 0;
            for (const id of act.ledger_ids) {
              const u = await api.aiChatUndo(activeSlug, id).catch(() => ({ ok: false, message: "" }));
              if (u.ok) ok++;
            }
            if (ok) workspaceChanged();
            consume((m) => (m.ledgerIds ?? (m.ledgerId ? [m.ledgerId] : [])).length > 0 && !m.undone, { undone: true });
            setMessages((prev) => [...prev, {
              role: "assistant",
              content: ok === act.ledger_ids.length ? "✓ Undone." : ok ? `✓ Undid ${ok} of ${act.ledger_ids.length}.` : "✗ I couldn't undo that.",
            }]);
          } else {
            consume((m) => !!m.command && !m.resolved, { resolved: true });
          }
          setBusy(false);
          return;
        }
        setMessages([
          ...next,
          {
            role: "assistant",
            content: r.reply,
            // The records a workspace answer names open from the reply (#8864).
            ...(r.mentions?.length ? { refs: mergeRefs(r.mentions) } : {}),
            // A learned command is an OFFER. Basic mode answers a keystroke; it
            // must never write to the workspace on its own, however sure the
            // match is.
            ...(r.command ? { command: { ...r.command, message: text } } : {}),
          },
        ]);
      } catch (e) {
        setMessages([...next, { role: "assistant", content: basicFailureReply(e) }]);
      } finally {
        setBusy(false);
      }
      return;
    }

    setBusy(true);
    try {
      // A control word that points at the last card's change ("undo", "put it
      // back") is the card's Undo, whichever way the chat is answered: the
      // same server rule basic mode runs, asked with the ledger handles only,
      // so "yes" and "again" stay the model's to read. Without this the
      // model composed a fresh +1 stock write for "put it back" (rig,
      // 2026-09-13): right count, wrong road, a second ledger row.
      const target = undoTarget(next);
      if (target && text.trim().split(/\s+/).length <= 6) {
        // Classified as the server's undo rule reads it.
        const control = await api.answerBasic(activeSlug, text, undoAsk(target)).catch(() => null);
        const undoAct = control?.act?.kind === "undo" ? control.act : null;
        if (undoAct && target.kind === "card") {
          // "Undo that" said to a card nobody pressed: nothing was done, so
          // the card is dropped, by name (#8738).
          const card = next[target.index]!;
          dropCard(target.index, `Nothing was done: I dropped “${card.content.trim()}”.`);
          setBusy(false);
          return;
        }
        if (undoAct && (target.kind === "failed" || target.kind === "unchanged")) {
          // The newest thing is a turn that did not go through (#9509) or a
          // request that changed nothing (#9579): "that" is it, never an
          // older change behind it.
          setMessages((prev) => [...prev, { role: "assistant", content: target.kind === "failed" ? AFTER_A_FAILED_TURN : AFTER_NOTHING_CHANGED }]);
          setBusy(false);
          return;
        }
        if (undoAct && target.kind === "change") {
          let ok = 0;
          const undoSaid: string[] = [];
          for (const id of undoAct.ledger_ids) {
            const u = await api.aiChatUndo(activeSlug, id).catch(() => ({ ok: false, message: "" }));
            if (u.ok) {
              ok++;
              if (typeof u.message === "string") undoSaid.push(u.message);
            }
          }
          if (ok) workspaceChanged();
          setMessages((prev) => [
            ...prev.map((m, i) => (i === target.index ? { ...m, undone: true } : m)),
            { role: "assistant", content: undoneSaid(target.said, ok, undoAct.ledger_ids.length, undoSaid) },
          ]);
          setBusy(false);
          return;
        }
      }
      // Start a PERSISTED turn and follow it, rather than holding one request
      // open for the whole loop. The turn lives server-side: progress streams
      // in as it happens, a refresh resubscribes to the same id, and a second
      // tab of the same workspace sees it too (see followTurn + the on-open
      // check in the mount effect).
      const started = await api.aiChatStart(
        activeSlug,
        historyToSend(next),
        getChatPageContext() ?? undefined,
        getChatSelection() ?? undefined,
      );
      // NOT cleared on send. A conversation stays about the thing it is about:
      // Cobb asks which shelves you mean, you answer, and an answer with no
      // context is how he ends up asking the same question twice. It goes when
      // you drop it, when you tick something else, or when the page it came
      // from does.
      rememberOpenTurn(started.turn_id);
      await followTurn(started.turn_id, next);
    } catch (e) {
      const msg = errorSentence(e, "Something went wrong.");
      setBusy(false);
      saidItFailed(msg);
      // The connection went as it left: refused there and then, never kept to
      // send later (#9673), so the words go back in the box to send again,
      // unless something new was typed meanwhile.
      if (e instanceof ApiError && e.status === 0) setInput((cur) => (cur.trim() ? cur : text));
    }
  }

  // ── Following a persisted turn ────────────────────────────────────────────
  //
  // One turn id, three readers that all behave the same: the tab that started
  // it, a tab that refreshed mid-turn, and a second tab that opened the chat.
  // Progress events render as a live "working" line under the user's message;
  // the `done` event carries the same response the blocking POST used to
  // return and goes through applyResponse, so the final render is identical.

  const openTurnKey = () => personalChatKey("turn", me, activeSlug);
  function rememberOpenTurn(id: string | null) {
    const key = openTurnKey();
    if (!key) return;
    try {
      if (id) localStorage.setItem(key, id);
      else localStorage.removeItem(key);
    } catch {
      /* private mode */
    }
  }

  const followingRef = useRef<{ id: string; abort: () => void } | null>(null);
  /** What has happened so far, oldest first. A LIST, not one line.
   *
   *  The panel used to show a single replaced string, so a ninety-second turn
   *  read as the word "Thinking" for a minute and a half: every step scrolled
   *  past invisibly and the one thing left on screen was the least informative.
   *  Keeping them means the wait shows its work. */
  const [steps, setSteps] = useState<TurnStep[]>([]);
  /** The same list, readable when the answer lands (the answer keeps it). */
  const stepsRef = useRef<TurnStep[]>([]);
  useEffect(() => {
    stepsRef.current = steps;
  }, [steps]);
  /** Ledgered writes a relayed assistant made during this turn, waiting for the
   *  answer they belong beside. Each one is an Undo the person can press. */
  const relayApplied = useRef<Msg[]>([]);
  const selection = useChatSelection();

  // A half-written question is work. Reloading the page (or being reloaded by a
  // deploy) threw it away, which is the kind of small loss that teaches people
  // not to type anything long in the box. Per person and workspace, on this device.
  const draftKey = personalChatKey("draft", me, activeSlug);
  useEffect(() => {
    if (!draftKey) return;
    try {
      const saved = localStorage.getItem(draftKey);
      if (saved) setInput((cur) => (cur ? cur : saved));
    } catch {
      /* private mode */
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draftKey]);
  const waitingKey = personalChatKey("waiting", me, activeSlug);
  const [waitingToSend, setWaitingToSend] = useState(false);
  const markWaiting = (on: boolean) => {
    setWaitingToSend(on);
    try {
      if (!waitingKey) return;
      if (on) localStorage.setItem(waitingKey, "1");
      else localStorage.removeItem(waitingKey);
    } catch {
      /* private mode */
    }
  };
  useEffect(() => {
    try {
      setWaitingToSend(Boolean(waitingKey && localStorage.getItem(waitingKey)));
    } catch {
      /* private mode */
    }
  }, [waitingKey]);
  const [backOnline, setBackOnline] = useState(0);
  useEffect(() => {
    const on = () => setBackOnline((n) => n + 1);
    window.addEventListener("online", on);
    return () => window.removeEventListener("online", on);
  }, []);
  // Back online with a message waiting: it goes, once.
  useEffect(() => {
    if (!waitingToSend || busy || browserOffline()) return;
    if (!input.trim()) {
      markWaiting(false);
      return;
    }
    void send();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [waitingToSend, backOnline, busy, input]);
  useEffect(() => {
    if (!draftKey) return;
    try {
      if (input.trim()) localStorage.setItem(draftKey, input);
      else localStorage.removeItem(draftKey);
    } catch {
      /* private mode */
    }
  }, [input, activeSlug, draftKey]);
  // Only while the panel is open: watching every selection change in the app
  // otherwise is work nobody asked for.
  useSelectionCapture(open);
  /** The turn currently being followed — the id an "undo all" names. */
  const turnIdRef = useRef<string | null>(null);
  /** Which card is being put back, and how far along. */
  const [undoing, setUndoing] = useState<{ idx: number; done: number; total: number } | null>(null);
  const [startedAt, setStartedAt] = useState<number | null>(null);
  /** The answer as it is being written. Rendered under the steps, so the words
   *  appear where the reply will end up rather than in a separate place that
   *  then vanishes. */
  const [streaming, setStreaming] = useState("");
  const [elapsed, setElapsed] = useState(0);

  useEffect(() => {
    if (startedAt == null) return;
    const t = setInterval(() => setElapsed(Math.floor((Date.now() - startedAt) / 1000)), 1000);
    return () => clearInterval(t);
  }, [startedAt]);

  /** Fold one event into the step list. */
  function applyEvent(kind: string, data: Record<string, unknown>): void {
    setSteps((prev) => {
      switch (kind) {
        case "thinking":
        case "step":
        case "tool":
        case "tool-result":
          return foldStep(prev, kind, data);
        case "applied": {
          // A step that carries a ledger id is a change the person can put
          // back. The in-app path builds those cards from the turn's result;
          // a relayed assistant's writes are applied one at a time, from the
          // far side of the model call, so THIS is where they arrive.
          // A relayed assistant's writes arrive HERE rather than in the turn's
          // result, so this is the only place that knows the workspace just
          // changed.
          workspaceChanged();
          const bulkIds = Array.isArray(data.ledger_ids)
            ? (data.ledger_ids as unknown[]).filter((x): x is string => typeof x === "string")
            : [];
          if (bulkIds.length > 1) {
            const key = bulkIds.join(",");
            if (!relayApplied.current.some((m) => (m.ledgerIds ?? []).join(",") === key)) {
              const relayRefs = refsOfResponse({
                applied: [data as { entity?: { kind: string; id?: string; label?: string }; touched?: ChatEntityRef[] }],
              });
              relayApplied.current.push({
                role: "assistant",
                content: String(data.summary ?? `Made ${countOf(bulkIds.length, "change")}.`),
                resolved: true,
                ...(relayRefs.length ? { refs: relayRefs } : {}),
                ...(data.destination && typeof data.destination === "object" ? { destination: data.destination as { kind: string; label: string } } : {}),
                ledgerIds: bulkIds,
                ...(turnIdRef.current ? { undoTurnId: turnIdRef.current } : {}),
                undoable: data.undoable === true,
              });
            }
          } else if (typeof data.ledger_id === "string") {
            // Held aside rather than pushed into the conversation now: the
            // turn's final render is built from the message list as it was
            // when the turn STARTED, so anything appended mid-turn is
            // discarded when the answer lands. These are handed to that
            // render instead, and arrive with the answer, exactly where the
            // in-app path puts them.
            // One ledger row is one card, however many times its event is
            // seen: a follower that reconnects replays, a second tab follows
            // the same turn, and React mounts an effect twice in development.
            // Undo is idempotent, but showing the same change twice tells the
            // person their shelf was created twice.
            const id = String(data.ledger_id);
            if (relayApplied.current.some((m) => m.ledgerId === id)) return prev;
            relayApplied.current.push({
              role: "assistant",
              content: String(data.summary ?? "Done."),
              resolved: true,
              ledgerId: id,
              undoable: data.undoable === true,
            });
          }
          // Resolve the step that was already saying what it was doing, rather
          // than adding a line. "Adding a location" followed by `Applied:
          // {"id":"8943a0b0-0ff9-41dd…","short_name":null,"depth":0}` tells a
          // person nothing they wanted and buries the steps that do.
          const name = typeof data.summary === "string" && data.summary.length <= 60 && !data.summary.startsWith("{")
            ? data.summary
            : null;
          const copy = [...prev];
          for (let i = copy.length - 1; i >= 0; i--) {
            const at = copy[i];
            if (at && at.state === "doing") {
              copy[i] = { ...at, state: "done" as const, ...(name ? { text: `${at.text}: ${name}` } : {}) };
              return copy;
            }
          }
          return [...copy, { text: name ? `Done: ${name}` : "Done", state: "done" as const }];
        }
        case "text-delta":
          // The answer has started arriving, so the step list has done its job.
          return prev.map((x) => (x.state === "doing" ? { ...x, state: "done" as const } : x));
        default:
          return prev;
      }
    });
  }

  async function followTurn(turnId: string, next: Msg[]) {
    turnIdRef.current = turnId;
    // One follower at a time; a newer turn supersedes an older subscription.
    followingRef.current?.abort();
    setBusy(true);
    setSteps([]);
    setStartedAt(Date.now());
    setElapsed(0);
    setStreaming("");

    // Catch up first: if the turn already finished (a refresh that came back
    // late), there is nothing to stream — just render its result.
    try {
      const { turn } = await api.aiChatTurn(activeSlug, turnId);
      if (turn.status === "done" && turn.result) {
        finishFollow(next, turn.result, await stepsOfTurn(turnId));
        return;
      }
      if (turn.status === "failed") {
        failFollow(turn.error ?? "Something went wrong.");
        return;
      }
    } catch {
      /* quiet: fall through to the stream, which says it if the turn is truly gone */
    }

    const ac = new AbortController();
    followingRef.current = { id: turnId, abort: () => ac.abort() };
    let last = 0;
    let settled = false;

    const handle = (ev: { id: string | null; event: string; data: string }) => {
      if (settled) return;
      const seq = ev.id ? Number(ev.id) : NaN;
      if (Number.isFinite(seq)) last = Math.max(last, seq);
      let data: Record<string, unknown> = {};
      try {
        data = JSON.parse(ev.data);
      } catch {
        /* ignore */
      }
      if (ev.event === "done") {
        settled = true;
        const result = (data as { result?: AiChatResponse }).result ?? null;
        if (result) finishFollow(next, result);
        else failFollow("The turn finished but sent no result.");
        return;
      }
      if (ev.event === "error") {
        settled = true;
        failFollow(String((data as { message?: string }).message ?? "Something went wrong."));
        return;
      }
      if (ev.event === "text-delta") {
        const piece = String((data as { text?: string }).text ?? "");
        if (piece) setStreaming((prev) => prev + piece);
      }
      applyEvent(ev.event, data);
    };

    // Read the stream; on a transport drop, reconnect from the last seq we
    // saw. The server replays after=N, so nothing is missed either way.
    (async () => {
      let attempts = 0;
      while (!settled && !ac.signal.aborted && attempts < 20) {
        try {
          await readSse(api.aiChatTurnEventsUrl(activeSlug, turnId, last), handle, { signal: ac.signal });
          if (settled || ac.signal.aborted) break;
          // Stream ended without done/error: the server closed on a finished
          // turn we did not see finish. Read the row.
          const { turn } = await api.aiChatTurn(activeSlug, turnId);
          if (turn.status === "done" && turn.result) {
            settled = true;
            finishFollow(next, turn.result);
          } else if (turn.status === "failed") {
            settled = true;
            failFollow(turn.error ?? "Something went wrong.");
          }
          break;
        } catch (e) {
          if (ac.signal.aborted) break;
          attempts++;
          // failure-text-ok: matched to tell a turn the server no longer has; nothing is shown
          if (/no such turn|404/.test((e as Error).message)) {
            settled = true;
            failFollow("That conversation is no longer running.");
            break;
          }
          await new Promise((r) => setTimeout(r, Math.min(1000 * attempts, 5000)));
        }
      }
    })();
  }

  /** A finished turn's steps, read back from its events, for a panel that
   *  arrived after it ended. Nothing to show is the empty list. */
  async function stepsOfTurn(turnId: string): Promise<TurnStep[]> {
    try {
      const { events } = await api.aiChatTurnEvents(activeSlug, turnId);
      return events.reduce<TurnStep[]>((acc, e) => foldStep(acc, e.kind, e.payload ?? {}), []);
    } catch {
      // quiet: the answer itself still shows; only its step list is missing.
      return [];
    }
  }
  function finishFollow(next: Msg[], r: AiChatResponse, readBack?: TurnStep[]) {
    rememberOpenTurn(null);
    const kept = settledSteps(readBack ?? stepsRef.current);
    setSteps([]);
    setStartedAt(null);
    setStreaming("");
    setBusy(false);
    // A relayed assistant's writes were applied one at a time from inside the
    // model call, so they are not in `r.applied` — they arrived as events. Put
    // their cards in front of the answer, where the in-app ones go.
    const relayCards = relayApplied.current;
    relayApplied.current = [];
    applyResponse(relayCards.length ? [...next, ...relayCards] : next, r, kept);
  }
  function failFollow(msg: string) {
    rememberOpenTurn(null);
    relayApplied.current = [];
    setSteps([]);
    setStartedAt(null);
    setStreaming("");
    setBusy(false);
    saidItFailed(msg);
  }

  /** A turn that failed answers its question in the conversation, not in a
   *  banner that is gone on the next reload. Without it the saved conversation
   *  held the question with nothing after it, and the next turn's model took
   *  that ask as still open: "Print a label for Shelf A" came back as a card
   *  to lend the drill, the request the failed turn had been about (#8738). */
  function saidItFailed(msg: string) {
    // The server's sentence as it is: it names which reason it was. Read for
    // words here, a connection that was switched off or refused became "AI
    // isn't enabled for this workspace yet" (#10072).
    setError(null);
    setMessages((m) => [...m, { role: "assistant", content: msg, failed: true }]);
    // Whatever it was, what this panel believes about AI here is now in doubt.
    void qc.invalidateQueries({ queryKey: aiAvailabilityKeys.status(activeSlug) });
  }

  // On mount (and workspace change): is a turn already running for me? Two
  // sources, both cheap — the id this browser remembered, and the server's
  // own "open turn for this user" (which covers a turn started in another
  // tab or another browser). Either way, resubscribe rather than start blank.
  useEffect(() => {
    if (!activeSlug || aiOff) return;
    let cancelled = false;
    (async () => {
      let id: string | null = null;
      try {
        const key = openTurnKey();
        id = key ? localStorage.getItem(key) : null;
      } catch {
        /* private mode */
      }
      if (!id) {
        try {
          id = (await api.aiChatOpenTurn(activeSlug)).turn?.id ?? null;
        } catch {
          /* quiet: a background look for an open turn; none to resume is the usual answer */
        }
      }
      if (cancelled || !id) return;
      // Base the render on what this tab has, but make sure the turn's own
      // prompt is the last user message: a second tab that never sent it, or a
      // refresh that raced the history restore, would otherwise render the
      // reply under nothing.
      let base = messagesRef.current;
      try {
        const { turn } = await api.aiChatTurn(activeSlug, id);
        const lastUser = [...base].reverse().find((m) => m.role === "user");
        if (turn.prompt && lastUser?.content !== turn.prompt) {
          base = [...base, { role: "user", content: turn.prompt }];
          setMessages(base);
        }
      } catch {
        /* quiet: follow anyway; followTurn says it if the turn vanished */
      }
      if (cancelled) return;
      await followTurn(id, base);
    })();
    // Another tab of this browser started (or finished) a turn: the
    // remembered id changes under us. Follow the new one; on clear, nothing to
    // do - our own follower will see `done`. This is what keeps two open tabs
    // showing the same in-progress state, not just the same final answer.
    const onStorage = (e: StorageEvent) => {
      if (e.key !== openTurnKey() || cancelled) return;
      const next = e.newValue;
      if (next && next !== followingRef.current?.id) {
        void (async () => {
          let base = messagesRef.current;
          try {
            const { turn } = await api.aiChatTurn(activeSlug, next);
            const lastUser = [...base].reverse().find((m) => m.role === "user");
            if (turn.prompt && lastUser?.content !== turn.prompt) {
              base = [...base, { role: "user", content: turn.prompt }];
              setMessages(base);
            }
          } catch {
            return;
          }
          if (!cancelled) await followTurn(next, base);
        })();
      }
    };
    window.addEventListener("storage", onStorage);
    return () => {
      cancelled = true;
      window.removeEventListener("storage", onStorage);
      followingRef.current?.abort();
      followingRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [me, activeSlug, aiOff]);


  // Poll an async whole-workspace build until the draft leaves "building",
  // then swap the placeholder message for the preview + confirm (or an error).
  // Matches the message by buildDraftId so it survives new messages arriving.
  async function pollBuild(draftId: string) {
    const patch = (changes: Partial<Msg>) =>
      setMessages((prev) => prev.map((m) => (m.buildDraftId === draftId ? { ...m, ...changes } : m)));
    const started = Date.now();
    while (Date.now() - started < 330_000) {
      await new Promise((r) => setTimeout(r, 3000));
      let d;
      try {
        d = await api.authoringDraft(activeSlug, draftId);
      } catch {
        continue; // transient — keep polling
      }
      if (d.status === "building") continue;
      if (d.status === "validated" && d.validation?.preview) {
        const p = d.validation.preview;
        const adds = p.fields_added.length + p.wires_added.length + p.modules_to_enable.length;
        const seedCount = (d.seed_plan ?? []).reduce((n, g) => n + (g.records?.length ?? 0), 0);
        patch({
          building: false,
          content: d.interpretation ?? "Here's what I'll set up. Confirm?",
          ...(adds > 0 ? { proposal: { kind: "build", draft_id: draftId }, buildPreview: p, buildSeedCount: seedCount } : {}),
        });
        return;
      }
      patch({
        building: false,
        content:
          d.status === "failed"
            ? "I couldn't set that up just now. Mind trying again, or describe the main things you want to track?"
            : (d.interpretation ? d.interpretation + "\n\n" : "") +
              "I couldn't turn that into a clean setup automatically. Try describing the main things you want to track (one per line) and I'll try again.",
      });
      return;
    }
    patch({ building: false, content: "That took longer than expected. Try again in a moment." });
  }

  function markResolved(idx: number) {
    setMessages((prev) => prev.map((m, i) => (i === idx ? { ...m, resolved: true } : m)));
  }

  async function confirm(idx: number, way?: AiChatProposal) {
    const m = messages[idx];
    const proposal = way ?? m?.proposal;
    if (!m || !proposal || busy) return;
    setBusy(true);
    try {
      const r = await api.aiChatExecute(activeSlug, proposal, undefined, way ? undefined : m.offerId, way ? undefined : m.leaveOut);
      markResolved(idx);
      setMessages((prev) => prev.map((x, i) => (i === idx ? { ...x, offerState: { status: r.ok ? "confirmed" : "failed", message: r.message, ...(r.lines ? { lines: r.lines } : {}) } } : x)));
      if (r.ok) {
        // Anything open alongside the chat (the put-away plan, pickers) can
        // react — Cobb just changed the workspace.
        workspaceChanged();
      }
      if (r.lines) {
        const said = planSaid(r.message, r.lines);
        setMessages((prev) => [...prev, { role: "assistant", ...said }]);
        return;
      }
      // The executed write carries its change-ledger id — the Undo handle.
      // And the record it was about: what the result names, and the record
      // the proposal ran on, so "✓ Done." still shows what it was done to.
      // A plan answers with each step that ran, so each is a done card with
      // the Undo its own change has, the same as inside a turn.
      if (r.ok && r.applied?.length) {
        const steps = appliedCards(r.applied, null);
        setMessages((prev) => [...prev, ...steps]);
        return;
      }
      const refs = r.ok ? mergeRefs(refsOfResponse({ applied: [r] }), [refOfProposal(proposal)]) : [];
      setMessages((prev) => [
        ...prev,
        {
          role: "assistant",
          content: (r.ok ? "✓ " : "✗ ") + r.message,
          ...(refs.length ? { refs } : {}),
          ...(r.ok && r.ledger_id
            ? { resolved: true, ledgerId: r.ledger_id, undoable: r.undoable, entityKind: r.entity?.kind, entityId: r.entity?.id }
            : {}),
        },
      ]);
    } catch (e) {
      markResolved(idx);
      // Answered somewhere else (another tab, another device): the card shows
      // what became of it there, instead of an error about this press.
      if (e instanceof ApiError && e.status === 409 && m.offerId) {
        await refreshOffers([m.offerId]);
        return;
      }
      // No line went through: the card says why for each, from the kept offer.
      if (m.offerId && scriptPlanOf(proposal)) await refreshOffers([m.offerId]);
      const msg = errorSentence(e, "Couldn't do that.");
      setMessages((prev) => [...prev, { role: "assistant", content: "✗ " + msg }]);
    } finally {
      setBusy(false);
    }
  }

  function cancel(idx: number) {
    dropCard(idx, "Okay, left it alone.");
  }

  function dropCard(idx: number, said: string) {
    const m = messages[idx];
    markResolved(idx);
    setMessages((prev) => [
      ...prev.map((x, i) => (i === idx ? { ...x, offerState: { status: "cancelled" as const } } : x)),
      { role: "assistant", content: said },
    ]);
    if (m?.offerId) void api.aiChatCancelOffer(activeSlug, m.offerId).catch(() => undefined);
  }

  /** Redraw the cards from the offers the server keeps. */
  async function refreshOffers(ids: string[]) {
    if (!activeSlug || !ids.length) return;
    try {
      const { items } = await api.aiChatOffers(activeSlug, ids);
      setMessages((prev) => applyOfferStates(prev, items));
    } catch {
      /* quiet: a background redraw; offline, the cards stand as this device last saw them */
    }
  }

  /** One done line of a script's plan, put back by itself. */
  async function undoPlanLine(idx: number, line: LineOutcome) {
    if (!line.ledger_id || busy) return;
    const say = (said: string, ok: boolean) =>
      setMessages((prev) => prev.map((x, i) => (i === idx ? { ...x, linesUndone: { ...x.linesUndone, [line.line]: { said, ok } } } : x)));
    try {
      const r = await undoMut.mutateAsync(line.ledger_id);
      say(r.message, r.ok);
      if (r.ok) workspaceChanged();
    } catch (e) {
      say(errorSentence(e, "Couldn't undo that."), false);
    }
  }

  async function undoWrite(idx: number, force = false) {
    const m = messages[idx];
    const handles = m?.ledgerIds ?? (m?.ledgerId ? [m.ledgerId] : []);
    // `undone` marks a card whose undo has run. A FORCED press is the second
    // half of that same undo — the part the first press deliberately held back
    // and told the person about — so it is not blocked by it.
    if (!m || handles.length === 0 || (m.undone && !force) || busy) return;
    try {
      // One press, every row the instruction made. Reversed newest-first so a
      // later change never depends on an earlier one still being there, and
      // counted rather than narrated: sixty "↩ Deleted Shelf 3." lines is not
      // a report, it is the same wall of text the cards were meant to replace.
      // ONE instruction, one request. The server holds the changes that turn
      // made and puts them back newest-first; the client does not post sixty
      // ids and hope its list is the same list.
      if (m.undoTurnId && handles.length > 1) {
        setUndoing({ idx, done: 0, total: handles.length });
        const r = await api.aiChatUndoTurn(activeSlug, m.undoTurnId, force);
        setUndoing(null);
        setMessages((prev) => {
          const copy = [...prev];
          if (copy[idx]) {
            const patch: Msg = { ...copy[idx]!, undone: r.ok, undoResult: r.message, undoOk: r.ok };
            // The offer is cleared FIRST, so a second press cannot leave the
            // button that produced it sitting under its own answer.
            delete patch.offerForceTurnId;
            delete patch.offerForceCount;
            // The dead end becomes a choice: it names what it left and lets the
            // person say "those too". Nothing happens until they do, and it
            // sits on the card it is about.
            if (r.can_force && !force) {
              patch.offerForceTurnId = m.undoTurnId;
              patch.offerForceCount = (r.held ?? []).length;
            }
            copy[idx] = patch;
          }
          return copy;
        });
        return;
      }
      const outcomes = [];
      const total = handles.length;
      for (const h of [...handles].reverse()) {
        // No turn to name (an older card, or a single change): press the
        // handles this card holds, counting out loud — a button that only
        // greys out for a minute is the same "is it stuck?" as before.
        if (total > 1) setUndoing({ idx, done: outcomes.length, total });
        outcomes.push(await undoMut.mutateAsync(h));
      }
      setUndoing(null);
      const ok = outcomes.filter((o) => o.ok).length;
      const message =
        outcomes.length === 1
          ? outcomes[0]!.message
          : ok === outcomes.length
            ? `Put back all ${ok}.`
            : `Put back ${ok} of ${outcomes.length}. ${outcomes.find((o) => !o.ok)?.message ?? ""}`;
      setMessages((prev) => {
        const copy = [...prev];
        if (copy[idx]) copy[idx] = { ...copy[idx]!, undone: ok > 0, undoResult: message, undoOk: ok > 0 };
        return copy;
      });
    } catch (e) {
      setUndoing(null);
      const msg = errorSentence(e, "Couldn't undo that.");
      setMessages((prev) => {
        const copy = [...prev];
        if (copy[idx]) copy[idx] = { ...copy[idx]!, undoResult: msg, undoOk: false };
        return copy;
      });
    }
  }

  if (!activeSlug) return null;

  return (
    <RailTabContent
      id="cobb"
      title={
        <>
              {/* The bust is always the wave — it takes no pose (see CobbBust).
                  In dev this is also the pose-cycler button, but what it cycles is
                  the FULL-BODY Cobb below, which is where poses are reviewable. */}
              {import.meta.env.DEV ? (
                <button
                  aria-label={`Cobb: cycle the full-body pose below: ${devPose} (dev only)`}
                  type="button"
                  onClick={() => setDevPose((p) => COBB_POSES[(COBB_POSES.indexOf(p) + 1) % COBB_POSES.length]!)}
                  title={`Cobb: cycle the full-body pose below: ${devPose} (dev only)`}
                  className="rounded hover:bg-subtle/60 dark:hover:bg-slate-800/60 transition"
                >
                  <CobbBust size={42} title="Cobb" className="cobb-lift" />
                </button>
              ) : (
                <CobbBust size={42} title="Cobb" className="cobb-lift" />
              )}
          Ask Cobb
          {import.meta.env.DEV && (
            <span className="font-mono text-[10px] font-normal text-faint">{devPose}</span>
          )}
        </>
      }
      actions={
        messages.length > 0 ? (
          <button
            type="button"
            onClick={clearChat}
            disabled={busy}
            className="text-faint hover:text-content dark:hover:text-mortar-200 transition p-1 disabled:opacity-50"
            aria-label="Clear conversation"
            title={busy ? "Wait for Cobb to finish before clearing this conversation" : "Clear this conversation"}
          >
            <Trash2 size={15} />
          </button>
        ) : null
      }
    >

          {/* Tool consent, always visible while AI is on: since the agent loop,
              Cobb READS records into prompts (and with a shared AI that data
              transits another member's connection) — so both capabilities are
              user-switchable right where they act. Enforced server-side. */}
          {!aiOff && (
            <div className="px-4 pt-2 pb-1 shrink-0 flex items-center gap-2 flex-nowrap min-w-0">
              {/* ONE ROW, always. Wrapping let a long model name push the third
                  chip onto a second line; now the row cannot wrap and the model
                  chip truncates instead (it is the one with a variable label). */}
              <ConsentToggle
                on={prefs.read_tools}
                onToggle={() => setPrefs.mutate({ ...prefs, read_tools: !prefs.read_tools })}
                icon={<Eye size={11} />}
                label="Read my data"
                title="Let Cobb search and read this workspace's records, your notes on them included, to answer you. What it reads is sent to the workspace's AI provider."
              />
              {/* Claude-Code-style write mode, cycled by click: Ask → Auto → Off.
                  Auto = record changes apply immediately (every one ledgered +
                  undoable); ACTIONS still ask — they can be irreversible. */}
              <WriteModeChip
                mode={prefs.write_mode}
                onCycle={() =>
                  setPrefs.mutate({
                    ...prefs,
                    write_mode: prefs.write_mode === "ask" ? "auto" : prefs.write_mode === "auto" ? "off" : "ask",
                  })
                }
              />
              <ModelChip
                menu={modelsQ.data}
                busy={setPrefs.isPending}
                onPick={(choice) =>
                  setPrefs.mutate(
                    choice
                      ? { read_tools: prefs.read_tools, write_mode: prefs.write_mode, ...choice }
                      : { read_tools: prefs.read_tools, write_mode: prefs.write_mode, provider_id: null, model: null, credential_id: null },
                    { onSuccess: () => void qc.invalidateQueries({ queryKey: aiAvailabilityKeys.chatModels(activeSlug) }) },
                  )
                }
                onRetry={() =>
                  void api.aiChatModels(activeSlug, true).then((m) => qc.setQueryData(aiAvailabilityKeys.chatModels(activeSlug), m)).catch(() => undefined)
                }
              />
            </div>
          )}

          {/* Up-front, before-you-type: if AI is off, say so now (with a connect
              path) instead of failing after the first message. Pinned below the
              header so it's the first thing you see on open. */}
          {aiOff && (
            <div className="px-4 pt-3 shrink-0">
              <AiOffNotice status={aiStatus} compact>
                <strong>AI chat isn't connected - Cobb's in basic mode.</strong> I can
                help you find your way around, but I can't search your workspace or make
                changes yet.{" "}
              </AiOffNotice>
            </div>
          )}

          <div ref={setScrollEl} className="flex-1 overflow-y-auto px-4 py-4 space-y-4">
            {/* The big Cobb is the EMPTY panel — nothing said, nothing typed.
                He steps aside the moment there is something to show, so his
                first answer arrives exactly where every later one does: inline,
                on the left, at reply size. Otherwise the first reply appears
                UNDER a full-size Cobb, with a second small Cobb beside it, and
                the panel has two of him in it.

                Keyed off the composer having text rather than off the answer
                itself, so he leaves once, when you start typing, instead of
                flickering in and out as a half-typed sentence stops and starts
                matching. Clear the box and he comes back. */}
            {messages.length === 0 && !peek && !busy && !input.trim() && (
              <div className="mt-6 px-4 flex flex-col items-center text-center">
                <Cobb pose={devPose} size={150} title="Cobb" className="cobb-lift" />
                <p className="text-xs text-faint dark:text-slate-500 leading-relaxed mt-2">
                  {aiOff ? (
                    <>Ask me the basics - "what can you do", "how do I add a part", "where do I scan". Some changes work
                    right now: type "make Shelf 1 through 3 in Garage", press Do it, and "undo" puts it back.{" "}
                    {/* "connect AI up top" is only true when there is something to
                        connect. With the operator switch off the notice above says
                        so and offers no link, and this line must not contradict it.
                        The built-in commands run without AI (#7591), so neither
                        line says changes need it. */}
                    {aiStatusLine(aiStatus)?.cta
                      ? "For open questions about your data, connect AI up top."
                      : "Open questions about your data need AI, which is off here."}</>
                  ) : (
                    // The last line must match the write-mode chip: "I'll check
                    // with you" is only true in ASK mode — in AUTO, changes apply
                    // as we go; in OFF, nothing changes (reported 2026-07-11).
                    <>Ask about your workspace, or tell me to do something - "add a part called Widget", "what's low on
                    stock?".{" "}{{
                      ask: "I'll check with you before I change anything.",
                      auto: "Changes apply as we go, and every one is tracked so you can undo it.",
                      off: "I won't make any changes right now, just ask me things.",
                    }[prefs.write_mode]}</>
                  )}
                </p>
              </div>
            )}
            {/* DEV ONLY — the big Cobb normally lives in the empty state, so he
                vanishes the moment a conversation starts and you can no longer
                see the pose you're reviewing. While a non-idle pose is selected,
                keep him pinned above the turns. Idle behaves exactly like prod. */}
            {import.meta.env.DEV && messages.length > 0 && devPose !== "idle" && (
              <div className="flex flex-col items-center border-b border-dashed border-line dark:border-slate-700 pb-3">
                <Cobb pose={devPose} size={150} title={`Cobb ${devPose}`} className="cobb-lift" />
                <span className="font-mono text-[10px] text-faint mt-1">dev preview · {devPose}</span>
              </div>
            )}
            {messages.map((m, i) => {
              const scriptPlan = scriptPlanOf(m.proposal);
              const el =
              m.role === "user" ? (
                <div key={i} className="flex items-start justify-end gap-1.5">
                  {/* What the message was sent WITH, to the LEFT of it: the
                      space beside a right-aligned bubble is already empty, and
                      a line above would cost height on every message that had
                      context. Scrolled back to weeks later, "tell me about
                      these" still says which two racks it meant. */}
                  {m.sentWith && (
                    <span
                      className="mt-1 shrink min-w-0 max-w-[45%] inline-flex items-center gap-1 rounded-md border border-cobble-300 dark:border-cobble-700 bg-cobble-50 dark:bg-cobble-900 px-1.5 py-0.5 text-[10px] text-cobble-800 dark:text-cobble-100"
                      title={m.sentWith.text ?? m.sentWith.label}
                    >
                      <span className="truncate">{m.sentWith.label}</span>
                    </span>
                  )}
                  <div className="inline-block max-w-[88%] rounded-lg px-3 py-2 text-sm whitespace-pre-wrap break-words bg-cobble-600 text-white text-left">
                    {m.content}
                  </div>
                </div>
              ) : m.offerState?.status === "replaced" ? (
                // A card a later plan replaced folds to one line: never a
                // second live-looking card beside the one that counts.
                <div key={i} className="text-left">
                  <p className="text-[11px] text-muted dark:text-slate-400" data-testid="offer-outcome">
                    <span className="line-through">{m.content}</span> · {offerOutcomeWords(m.offerState)}
                  </p>
                </div>
              ) : (
                <div key={i} className="text-left">
                  <div className="prose prose-sm dark:prose-invert max-w-none text-content dark:text-mortar-100 prose-p:my-1.5 prose-headings:my-2 prose-ul:my-1.5 prose-ol:my-1.5 prose-li:my-0.5 prose-pre:my-2 break-words">
                    {/* Every record the turn named is a link to its page here,
                        in the card AND in Cobb's own sentences, and the renderer
                        draws a record link as a chip (entity-chips.ts). A delete
                        card is built rather than parsed: its one record, and
                        the word that says it will not come back. */}
                    {m.proposal?.kind === "delete" && !m.resolved && m.proposal.entity_label ? (
                      <p>
                        Delete{" "}
                        {detailRoute(m.proposal.entity_kind, m.proposal.entity_id) ? (
                          <ChatRefChip
                            slug={activeSlug ?? ""}
                            href={detailRoute(m.proposal.entity_kind, m.proposal.entity_id) ?? undefined}
                            onGo={(to) => {
                              setOpen(false);
                              navigate(to);
                            }}
                          >
                            {m.proposal.entity_label}
                          </ChatRefChip>
                        ) : (
                          <ChatRefName slug={activeSlug ?? ""} kind={m.proposal.entity_kind}>
                            {m.proposal.entity_label}
                          </ChatRefName>
                        )}{" "}
                        <PermanentTag />
                      </p>
                    ) : (
                      <MarkdownText components={mdComponents}>
                        {linkifyMarkdown(m.content, mergeRefs(m.refs, [refOfProposal(m.proposal)]), detailRoute)}
                      </MarkdownText>
                    )}
                    {/* A card about a record whose words do not say which
                        ("✓ Done." after adjusting its stock) still shows the
                        record: the same chip, after the words. Only the refs
                        the sentence left unnamed, and only ones with a page. */}
                    {(() => {
                      if (m.role !== "assistant" || m.proposal?.kind === "delete") return null;
                      const unnamed = refsLeftUnnamed(m.content, mergeRefs(m.refs, [refOfProposal(m.proposal)]), detailRoute);
                      if (unnamed.length === 0) return null;
                      return (
                        <p className="mt-1 flex flex-wrap gap-1">
                          {unnamed.map((r) => (
                            <ChatRefChip
                              key={`${r.kind} ${r.id}`}
                              slug={activeSlug ?? ""}
                              href={detailRoute(r.kind, r.id) ?? r.href}
                              onGo={(to) => {
                                setOpen(false);
                                navigate(to);
                              }}
                            >
                              {r.label}
                            </ChatRefChip>
                          ))}
                        </p>
                      );
                    })()}
                  </div>
                  {/* A workspace build running in the background — the longest
                      wait in the product, and the most literal `working`. */}
                  {m.building && (
                    <div className="mt-1 flex items-center gap-2 text-xs text-faint dark:text-slate-500">
                      <Cobb pose="working" size={52} title="Cobb, at work" className="cobb-lift shrink-0" />
                      Turning on modules and building your fields - this takes a minute or two…
                    </div>
                  )}
                  {/* He built it and is holding it out for you to check before it
                      lands — the same beat (and the same pose) the Build page
                      uses for "Built it. Verified it." */}
                  {m.buildPreview && !m.resolved && (
                    <div className="mt-2 flex items-start gap-2">
                      <Cobb pose="tada" size={48} title="Cobb presents the build" className="cobb-lift shrink-0" />
                      <div className="flex-1 min-w-0 rounded-lg border border-line dark:border-slate-700 bg-subtle dark:bg-slate-800/60 px-3 py-2 text-xs space-y-1.5">
                      {m.buildPreview.modules_to_enable.length > 0 && (
                        <div className="text-content dark:text-mortar-100">
                          <span className="text-faint">Turns on:</span> {m.buildPreview.modules_to_enable.join(", ")}
                        </div>
                      )}
                      {m.buildPreview.fields_added.length > 0 && (
                        <div>
                          <span className="text-faint">Adds {m.buildPreview.fields_added.length} field{m.buildPreview.fields_added.length === 1 ? "" : "s"}:</span>{" "}
                          {m.buildPreview.fields_added
                            .slice(0, 8)
                            .map((f) => `${f.display_label} (${kindLabel(f.entity_kind)})`)
                            .join(", ")}
                          {m.buildPreview.fields_added.length > 8 ? ", …" : ""}
                        </div>
                      )}
                      {m.buildPreview.wires_added.length > 0 && (
                        <div className="text-faint">
                          Adds {m.buildPreview.wires_added.length} automation{m.buildPreview.wires_added.length === 1 ? "" : "s"}
                        </div>
                      )}
                      {!!m.buildSeedCount && m.buildSeedCount > 0 && (
                        <div className="text-content dark:text-mortar-100">
                          <span className="text-faint">Creates:</span> {m.buildSeedCount} starter record{m.buildSeedCount === 1 ? "" : "s"}
                        </div>
                      )}
                      </div>
                    </div>
                  )}
                  {/* He's proposing a change and waiting on your call — the
                      suggestion moment the `idea` pose was drawn for. Only while
                      it's unresolved: once you decide, he stops asking. */}
                  {/* Everything the change will touch, listed under the sentence
                      that names it. A card that said only "Move records into
                      another list" asked for trust; this offers a check. */}
                  {m.proposal?.kind === "action" && m.proposal.plan && !m.resolved && <PlanLines lines={m.proposal.plan.lines} />}
                  {/* One message's changes, one card: its steps in order, each
                      saying whether it can be undone, and one Confirm. */}
                  {m.proposal?.kind === "plan" && m.proposal.from !== "script" && !m.resolved && <PlanSteps steps={m.proposal.steps} />}
                  {/* What a script asked for: a line each, under its steps, and
                      each can be left out before the one Confirm. */}
                  {scriptPlan && !m.resolved && !planExpired(scriptPlan) && (
                    <ScriptPlanLines
                      plan={scriptPlan}
                      leaveOut={m.leaveOut ?? []}
                      disabled={busy}
                      onToggle={(line) => setMessages((prev) => prev.map((x, j) => (j === i ? { ...x, leaveOut: toggled(x.leaveOut ?? [], line) } : x)))}
                    />
                  )}
                  {m.proposal?.kind === "file" && m.proposal.lines?.length && !m.resolved ? <PlanLines lines={m.proposal.lines} /> : null}
                  {/* Every value a create or an update will write: the card is
                      what the person approves, so it shows them all, marks the
                      ones Cobb chose, and lets one be left out (#3658). */}
                  {(m.proposal?.kind === "create" || m.proposal?.kind === "update") && m.proposal.values?.length && !m.resolved ? (
                    <ProposalValues
                      values={m.proposal.values}
                      onRemove={(field) =>
                        setMessages((prev) =>
                          prev.map((x, j) =>
                            j === i && x.proposal && (x.proposal.kind === "create" || x.proposal.kind === "update") ? { ...x, proposal: withoutValue(x.proposal, field) } : x,
                          ),
                        )
                      }
                    />
                  ) : null}
                  {m.proposal?.kind === "action" && !m.proposal.plan && m.proposal.values?.length && !m.resolved ? (
                    <ProposalValues values={m.proposal.values} onRemove={() => {}} />
                  ) : null}
                  {/* Which one? The answer is a tap: it sends the person's own
                      sentence back with the record named, so the write runs
                      once, on the one they chose. Only until answered. */}
                  {m.steps && m.steps.length > 0 && <TurnSteps steps={m.steps} />}
                  {m.ways && m.ways.length > 0 && !m.resolved && (
                    <div className="mt-2 flex flex-wrap items-center gap-1.5" data-testid="chat-ways-out">
                      {m.ways.map((w) => (
                        <button
                          key={w.label}
                          type="button"
                          disabled={busy}
                          onClick={() => void confirm(i, w.proposal)}
                          className="inline-flex items-center gap-1 rounded-full bg-emerald-600 px-3 py-1 text-xs font-medium text-white hover:bg-emerald-700 disabled:opacity-50"
                        >
                          {w.label}
                        </button>
                      ))}
                      <button
                        type="button"
                        onClick={() => markResolved(i)}
                        className="inline-flex items-center rounded-full border border-line dark:border-slate-600 px-3 py-1 text-xs font-medium text-content dark:text-mortar-200 hover:bg-subtle dark:hover:bg-slate-800"
                      >
                        Cancel
                      </button>
                    </div>
                  )}
                  {m.choices && !m.resolved && i === messages.length - 1 && (
                    <div className="mt-2 flex flex-wrap items-center gap-1.5" data-testid="chat-choices">
                      {m.choices.map((c) => (
                        <button
                          key={c.say}
                          type="button"
                          onClick={() => {
                            setMessages((prev) => prev.map((x, j) => (j === i ? { ...x, resolved: true } : x)));
                            void send(c.say);
                          }}
                          disabled={busy}
                          className="rounded-full border border-cobble-300 dark:border-cobble-700 bg-cobble-50 dark:bg-cobble-950/40 text-accent hover:bg-cobble-100 dark:hover:bg-cobble-900/60 text-xs font-medium px-2.5 py-1 transition disabled:opacity-50"
                        >
                          {c.label}
                          {/* What the turn READ about this one, so the fact
                              that would settle it is on the tap. */}
                          {c.note && <span className="ml-1 font-normal text-muted">({c.note})</span>}
                        </button>
                      ))}
                    </div>
                  )}
                  {/* An answered offer says what became of it, after a reload
                      too: "Confirmed: Deleted …", "Cancelled", "Replaced by a
                      newer plan". Never a bare title with nothing under it. */}
                  {m.proposal && m.resolved && m.offerState && (
                    <p className="mt-1 text-[11px] text-muted" data-testid="offer-outcome">
                      {offerOutcomeWords(m.offerState, messages.slice(i + 1).map((x) => x.content))}
                    </p>
                  )}
                  {scriptPlan && m.resolved && m.offerState?.lines && (
                    <ScriptPlanOutcome lines={m.offerState.lines} undone={m.linesUndone ?? {}} busy={busy || undoMut.isPending} onUndo={(line) => void undoPlanLine(i, line)} />
                  )}
                  {scriptPlan && !m.resolved && planExpired(scriptPlan) && (
                    <p className="mt-1 text-[11px] text-muted" data-testid="plan-expired">
                      This plan is more than a day old, so it is not used any more. Nothing was changed. Ask again.
                    </p>
                  )}
                  {m.proposal && !m.resolved && !(scriptPlan && planExpired(scriptPlan)) && (
                    <div className="mt-2 flex items-center gap-2">
                      <Cobb pose="idea" size={44} title="Cobb suggests" className="cobb-lift shrink-0" />
                      <button
                        type="button"
                        onClick={() => void confirm(i)}
                        disabled={busy || (!!scriptPlan && linesLeft(scriptPlan, m.leaveOut ?? []) === 0)}
                        className="inline-flex items-center gap-1 rounded-md bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-medium px-2.5 py-1 transition disabled:opacity-50"
                      >
                        <Check size={13} /> {m.proposal.kind === "build" ? "Set it up" : "Confirm"}
                      </button>
                      <button
                        type="button"
                        onClick={() => cancel(i)}
                        disabled={busy}
                        className="rounded-md border border-line dark:border-slate-600 text-content dark:text-mortar-200 hover:bg-subtle dark:hover:bg-slate-800 text-xs font-medium px-2.5 py-1 transition disabled:opacity-50"
                      >
                        Cancel
                      </button>
                    </div>
                  )}
                  {/* A command this workspace taught itself. No AI was asked;
                      the sentence matched something it already knows how to do,
                      and it still waits to be told to go ahead. */}
                  {/* Several destinations: one section each, each with its own
                      Do this, Do all at the bottom, and the card stays as the
                      record of what ran (a cancelled one keeps what did). */}
                  {m.serviceJob && activeSlug && <ServiceJobCard slug={activeSlug} jobId={m.serviceJob.id} capability={m.serviceJob.capability} />}
                  {m.command && (m.command.sections?.length ?? 0) > 1 && (
                    <div className="mt-2">
                      <div className="text-[11px] text-muted dark:text-slate-400">
                        {m.command.summary} · {commandOrigin(m.command.id, m.command.template)}
                      </div>
                      <PlanSections
                        sections={m.command.sections!}
                        runs={m.sections}
                        mode="card"
                        slug={activeSlug ?? ""}
                        routeFor={detailRoute}
                        onGo={goTo}
                        pickOne={!!m.command.pick_one}
                        busy={busy}
                        runningKey={runningSection?.idx === i ? runningSection.key : null}
                        undoingKey={undoingSection?.idx === i ? undoingSection.key : null}
                        {...(m.resolved
                          ? {}
                          : {
                              onRun: (key: string) => void runSection(i, key),
                              onRunAll: () => void runSectionsLeft(i),
                              onCancel: () => cancel(i),
                            })}
                        onUndo={(key: string) => void undoSection(i, key)}
                      />
                      <PlanNote note={m.command.note} leftHeading={m.command.leftHeading} also={m.command.also} slug={activeSlug ?? ""} routeFor={detailRoute} onGo={goTo} />
                    </div>
                  )}
                  {m.command && !((m.command.sections?.length ?? 0) > 1) && !m.resolved && (
                    <div className="mt-2">
                      <div className="text-[11px] text-muted dark:text-slate-400">
                        {m.command.summary} · {commandOrigin(m.command.id, m.command.template)}
                      </div>
                      {m.command.lines && <PlanLines lines={m.command.lines} />}
                      <PlanNote note={m.command.note} leftHeading={m.command.leftHeading} also={m.command.also} slug={activeSlug ?? ""} routeFor={detailRoute} onGo={goTo} />
                      <div className="mt-1.5 flex items-center gap-2">
                        <button
                          type="button"
                          onClick={() => void runCommand(i)}
                          disabled={busy}
                          className="inline-flex items-center gap-1 rounded-md bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-medium px-2.5 py-1 transition disabled:opacity-50"
                        >
                          <Check size={13} /> Do it
                        </button>
                        <button
                          type="button"
                          onClick={() => cancel(i)}
                          disabled={busy}
                          className="rounded-md border border-line dark:border-slate-600 text-content dark:text-mortar-200 hover:bg-subtle dark:hover:bg-slate-800 text-xs font-medium px-2.5 py-1 transition disabled:opacity-50"
                        >
                          Cancel
                        </button>
                      </div>
                    </div>
                  )}
                  {/* Save an answer: where it went, once saved; the offer, until then. */}
                  {m.savedTo ? (
                    <div className="mt-1.5 text-[11px] text-muted dark:text-slate-400" data-testid="answer-saved">
                      Saved to {m.savedTo.label}
                      {(() => {
                        const to = detailRoute(m.savedTo.kind, m.savedTo.id);
                        return to ? (
                          <>
                            {" · "}
                            <button type="button" onClick={() => goTo(to)} className="text-accent hover:underline">
                              Open
                            </button>
                          </>
                        ) : null;
                      })()}
                    </div>
                  ) : saveable(m) ? (
                    <div className="mt-1">
                      <button
                        type="button"
                        onClick={() => setSavingIdx(i)}
                        className="inline-flex items-center gap-1 text-[11px] text-muted hover:text-accent min-h-7"
                        data-testid="save-answer"
                      >
                        <Bookmark size={11} /> Save
                      </button>
                    </div>
                  ) : null}
                  {savingIdx === i && activeSlug && projectInstances.isFetched && (
                    <SaveAnswerSheet
                      slug={activeSlug}
                      text={m.content}
                      asked={[...messages.slice(0, i)].reverse().find((x) => x.role === "user")?.content ?? null}
                      hasPatterns={hasPatterns}
                      onClose={() => setSavingIdx(null)}
                      onSaved={(saved) => {
                        setSavingIdx(null);
                        setMessages((prev) => prev.map((x, k) => (k === i ? { ...x, savedTo: saved } : x)));
                        workspaceChanged();
                      }}
                    />
                  )}
                  {/* Take-me-there: after a create, offer a jump to the new
                      record instead of leaving the user to go hunt for it. Only
                      when the entity kind has a detail route. */}
                  {(() => {
                    const to = m.entityKind && m.entityId ? detailRoute(m.entityKind, m.entityId) : null;
                    return to ? (
                      <div className="mt-1.5">
                        <button
                          type="button"
                          onClick={() => {
                            setOpen(false);
                            navigate(to);
                          }}
                          className="rounded-md bg-cobble-600 hover:bg-cobble-500 text-white text-[11px] font-medium px-2.5 py-0.5 transition"
                        >
                          View it →
                        </button>
                      </div>
                    ) : null;
                  })()}
                  {/* Take-me-there for a MOVE: the things are somewhere new now,
                      and a card that says so without offering the way is half a
                      change. Only when that list has a page. */}
                  {(() => {
                    const to = m.destination ? listRoute(m.destination.kind) : null;
                    return to && m.destination ? (
                      <div className="mt-1.5">
                        <button
                          type="button"
                          onClick={() => {
                            setOpen(false);
                            navigate(to);
                          }}
                          className="rounded-md bg-cobble-600 hover:bg-cobble-500 text-white text-[11px] font-medium px-2.5 py-0.5 transition"
                        >
                          Open {m.destination.label} →
                        </button>
                      </div>
                    ) : null;
                  })()}
                  {/* An EXECUTED write (confirmed or auto-applied): the change-
                      ledger makes it reversible — Undo restores the before-image
                      (a recreated delete gets a new id, said honestly). */}
                  {/* What the undo did, where its button was. */}
                  {m.undoResult && (
                    <div
                      className={`mt-1.5 text-[11px] ${m.undoOk ? "text-muted dark:text-slate-400" : "text-ember-600 dark:text-ember-400"}`}
                    >
                      {(m.undoOk ? "↩ " : "✗ ") + m.undoResult}
                    </div>
                  )}
                  {/* The offer. It appears only after an undo has already told
                      the person what it left and why, and it names the count so
                      the second press is a decision, not a repeat of the first. */}
                  {m.offerForceTurnId && (
                    <div className="mt-1.5">
                      <button
                        type="button"
                        onClick={() => void undoWrite(i, true)}
                        disabled={undoMut.isPending}
                        className="rounded-md border border-line dark:border-slate-600 text-muted dark:text-slate-400 hover:text-ember-500 hover:border-ember-400 text-[11px] font-medium px-2 py-0.5 transition disabled:opacity-50"
                      >
                        {m.offerForceCount === 1 ? "Take that one back too" : `Take those ${m.offerForceCount} back too`}
                      </button>
                    </div>
                  )}
                  {(m.ledgerId || (m.ledgerIds?.length ?? 0) > 0) && m.undoable && !m.undone && !m.undoResult && (
                    <div className="mt-1.5">
                      <button
                        type="button"
                        onClick={() => void undoWrite(i)}
                        disabled={undoMut.isPending}
                        className="rounded-md border border-line dark:border-slate-600 text-muted dark:text-slate-400 hover:text-ember-500 hover:border-ember-400 text-[11px] font-medium px-2 py-0.5 transition disabled:opacity-50"
                      >
                        {undoing?.idx === i
                          ? m.undoTurnId
                            ? `Putting back ${undoing.total}…`
                            : `Putting back ${undoing.done + 1} of ${undoing.total}…`
                          : (m.ledgerIds?.length ?? 0) > 1
                            ? `↩ Undo all ${m.ledgerIds!.length}`
                            : "↩ Undo"}
                      </button>
                    </div>
                  )}
                  {m.undone && !m.undoResult && <div className="mt-1 text-[11px] text-faint">↩ undone</div>}
                </div>
              );
              return el;
            })}
            {/* Waiting on a reply. Cobb's poses are STATES, not decoration, so
                the wait is where `working` belongs: he's at the bench while you
                wait, instead of a generic dot. Deliberately small and static —
                he shows up because something is happening, and leaves when it
                stops. */}
            {/* Cobb, answering before the question was even sent.
                It is HIM talking, in his own bubble, where his answers appear —
                not a widget bolted to the composer. Green because it has to be
                tellable apart from a real reply at a glance: this one came from
                the workspace itself, costs nothing, and is already true, so a
                reader should never have to wonder which kind of answer they are
                looking at. */}
            {/* Something this workspace already knows how to do fits what is
                being typed. It is Cobb saying so, in his own green bubble where
                his other no-AI answers appear, and it says the WHOLE plan:
                which five, into what. It used to sit in a strip of its own
                between the conversation and the composer, one truncated line
                behind a divider, which read as chrome and hid the part that
                mattered. Offered, not taken: enter still sends to the AI, tab
                or the button takes the cheaper door. */}
            {suggestion && !busy && (
              <div className="flex items-end gap-3">
                <Cobb pose="idea" size={46} title="Cobb already knows how" className="cobb-lift shrink-0" />
                <div className="cobb-bubble cobb-bubble-sm relative rounded-lg px-3 py-2 bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-900 min-w-0">
                  <div className="text-sm font-medium text-emerald-800 dark:text-emerald-300 break-words">
                    {suggestion.summary.replace(/\.\s*$/, "")}
                  </div>
                  {(suggestion.sections?.length ?? 0) > 1 ? (
                    <PlanSections sections={suggestion.sections!} mode="offer" tone="green" slug={activeSlug ?? ""} routeFor={detailRoute} onGo={goTo} />
                  ) : (
                    suggestion.lines && <PlanLines lines={suggestion.lines} tone="green" />
                  )}
                  <PlanNote note={suggestion.note} leftHeading={suggestion.leftHeading} also={suggestion.also} hint={suggestion.hint} tone="green" slug={activeSlug ?? ""} routeFor={detailRoute} onGo={goTo} />
                  {/* The rule's generic name ("move things into another list") is
                      not a sentence about THIS plan, and the plan above already
                      says everything. A command the workspace was TAUGHT still
                      says where it learned it, the way the command card does. */}
                  {!suggestion.id.startsWith("computed:") && (
                    <div className="text-[11px] text-emerald-700/80 dark:text-emerald-400/70 break-words">{commandOrigin(suggestion.id, suggestion.template)}</div>
                  )}
                  <div className="mt-1.5 flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => void acceptSuggestion()}
                      className="inline-flex items-center gap-1 rounded-md bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-medium px-2.5 py-1 transition"
                    >
                      <Wand2 size={13} /> {suggestion.pick_one ? "Choose" : "Do it"}
                    </button>
                    <kbd className="text-[10px] font-mono text-emerald-700/70 dark:text-emerald-400/60 border border-emerald-300 dark:border-emerald-800 rounded px-1">
                      tab
                    </kbd>
                    <span className="text-[10px] text-emerald-700/60 dark:text-emerald-400/50">no AI used</span>
                  </div>
                </div>
              </div>
            )}
            {peek && !busy && (
              <div className="flex items-end gap-3">
                <Cobb pose="idea" size={46} title="Cobb already knows" className="cobb-lift shrink-0" />
                <div className="cobb-bubble cobb-bubble-sm relative rounded-lg px-3 py-2 bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-900">
                  {/* The guide's answers are written as prose with bullets and
                      bold, the way his real replies are; the other two are one
                      short line, and marching them through a markdown renderer
                      would only cost them their crispness. */}
                  {peek.from === "guide" ? (
                    <div className="prose prose-sm dark:prose-invert max-w-none prose-p:my-1.5 prose-ul:my-1.5 prose-li:my-0.5 break-words text-emerald-800 dark:text-emerald-300 prose-strong:text-emerald-900 dark:prose-strong:text-emerald-200">
                      <MarkdownText>{peek.answer}</MarkdownText>
                    </div>
                  ) : peek.refs?.length ? (
                    // A name the workspace found ("where is my drill") is the
                    // record, and opens as one; the same chip his replies use.
                    <div className="text-sm font-medium text-emerald-800 dark:text-emerald-300 [&_p]:my-0">
                      <MarkdownText components={mdComponents}>{linkifyMarkdown(peek.answer, peek.refs, detailRoute)}</MarkdownText>
                    </div>
                  ) : (
                    <div className="text-sm font-medium text-emerald-800 dark:text-emerald-300">{peek.answer}</div>
                  )}
                  {peek.detail && peek.refs?.length ? (
                    <div className="text-[11px] text-emerald-700/80 dark:text-emerald-400/70 [&_p]:my-0">
                      <MarkdownText components={mdComponents}>{linkifyMarkdown(peek.detail, peek.refs, detailRoute)}</MarkdownText>
                    </div>
                  ) : peek.detail ? (
                    <div className="text-[11px] text-emerald-700/80 dark:text-emerald-400/70">{peek.detail}</div>
                  ) : null}
                  {/* Say which, honestly: the page's own state and a read of
                      your records are different claims, and one of them is not
                      about your data at all. */}
                  <div className="mt-0.5 text-[10px] text-emerald-700/60 dark:text-emerald-400/50">
                    {peek.from === "page"
                      ? "from the page you are on, no AI used"
                      : peek.from === "guide"
                        ? "from what Cobb already knows, no AI used"
                        : "straight from your workspace, no AI used"}
                  </div>
                </div>
              </div>
            )}
            {busy && (
              <div className="flex items-center gap-3">
                <Cobb pose="working" size={52} title="Cobb, at work" className="cobb-lift shrink-0" />
                {/* The "…" is HIS speech bubble (tail pointing back at him), not
                    a widget that happens to sit nearby — same device as the
                    Build greeting, in miniature. */}
                {/* Everything he has done, not just the latest word for it.
                    A single replaced line meant a 90-second turn showed
                    "Thinking" for a minute and a half while every step that
                    would have explained the wait scrolled past invisibly. The
                    list keeps them, the last one ticks along with the clock,
                    and the oldest fall off so it cannot grow past the panel. */}
                <div className="cobb-bubble cobb-bubble-sm relative rounded-lg px-3 py-2 bg-subtle dark:bg-slate-800 text-sm min-w-0" aria-live="polite">
                  {steps.length === 0 ? (
                    <span className="text-faint">…</span>
                  ) : (
                    <ul className="space-y-0.5">
                      {steps.slice(-5).map((st, i, shown) => (
                        <li key={`${st.text}-${i}`} className="flex items-baseline gap-1.5 leading-snug">
                          <span
                            className={
                              st.state === "done"
                                ? "text-emerald-600 dark:text-emerald-400 shrink-0"
                                : st.state === "failed"
                                  ? "text-ember-500 shrink-0"
                                  : "text-faint shrink-0"
                            }
                          >
                            {st.state === "done" ? "✓" : st.state === "failed" ? "✗" : "›"}
                          </span>
                          <div className={st.state === "doing" ? "min-w-0 text-content dark:text-mortar-200" : "min-w-0 text-faint"}>
                            {st.text}
                            {/* The clock rides the CURRENT step only, and only
                                once a wait is long enough to wonder about. */}
                            {st.state === "doing" && i === shown.length - 1 && elapsed >= 3 && (
                              <span className="ml-1 text-[10px] font-mono text-faint">{elapsed}s</span>
                            )}
                            {/* A script's own steps, the last few of them. */}
                            {st.run && st.run.length > 0 && (
                              <div className="mt-0.5">
                                <RunSteps steps={foldLive(st.run).slice(-3)} />
                              </div>
                            )}
                          </div>
                        </li>
                      ))}
                    </ul>
                  )}
                  {/* The answer, as it is written. Once words are arriving the
                      steps have said all they can, and this is the thing the
                      person was waiting for. */}
                  {streaming && (
                    <div className="mt-1.5 pt-1.5 border-t border-line/60 dark:border-slate-700/60 text-content dark:text-mortar-200 whitespace-pre-wrap">
                      {streaming}
                      <span className="inline-block w-1.5 h-3.5 ml-0.5 align-[-1px] bg-cobble-500 animate-pulse" />
                    </div>
                  )}
                </div>
              </div>
            )}
            {error && (
              <div className="text-xs text-ember-500 bg-ember-50 dark:bg-ember-900/20 rounded px-3 py-2">{error}</div>
            )}
            {conversationNotice && (
              <div role="status" className="text-xs text-ember-500 bg-ember-50 dark:bg-ember-900/20 rounded px-3 py-2">{conversationNotice}</div>
            )}
            {waitingToSend && (
              <div role="status" data-testid="cobb-waiting-to-send" className="text-xs text-muted dark:text-slate-400 bg-surface dark:bg-slate-800 border border-line dark:border-slate-700 rounded px-3 py-2">
                You're offline. Waiting to send your message: it goes when you're back.
              </div>
            )}
          </div>

          {/* What you are pointing at, held where you can see it — and drop it.
              A highlight is gone the moment the caret enters this box, so it is
              captured as a chip instead of being read back at send-time. */}
          <div ref={composer} className="border-t border-line dark:border-slate-700 p-3 flex flex-col gap-2 shrink-0">
            <div className="flex flex-wrap items-center gap-2 text-sm"><button type="button" className="text-accent underline" disabled={busy} onClick={() => documentInput.current?.click()}>Attach a receipt or document</button><input ref={documentInput} type="file" className="sr-only" aria-label="Attach a receipt or document" accept="application/pdf,image/*" onChange={event => { setDocumentFile(event.target.files?.[0] ?? null); event.target.value = ""; }} />{documentFile && <span className="min-w-0 break-words">{documentFile.name} <button type="button" className="underline" onClick={() => setDocumentFile(null)}>Remove</button></span>}</div>
            {selection && (
              // INSIDE the box, at its top. Three attempts got here:
              //   a row of its own above the composer — a second divider and a
              //     strip of chrome that read as a section;
              //   absolutely positioned over the composer's edge — no divider,
              //     but it covered the last line of the conversation and, being
              //     translucent, showed the words through itself.
              // Part of the input's own box is what "anchored to the top of the
              // text input" actually means: no divider between them, nothing
              // overlapping, opaque.
              <ContextChip
                label={selection.label}
                title={selection.text ?? selection.label}
                // The words, only when they add something. A highlight that
                // resolved to a record already reads as its name.
                detail={
                  selection.text && selection.text.trim() !== selection.label
                    ? `${selection.text.slice(0, 60)}${selection.text.length > 60 ? "…" : ""}`
                    : undefined
                }
                onRemove={() => clearChatSelection()}
              />
            )}
            <div className="flex items-end gap-2">
            <textarea
              ref={setTa}
              value={input}
              onChange={(e) => {
                setInput(e.target.value);
                // Typing ends the walk through history: what is in the box is
                // yours again, and Down should not drag an old draft back over it.
                setHistory(stopBrowsing);
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  void send();
                  return;
                }
                // Tab takes the free path when one is on offer. Only then: tab
                // is how you leave a text box, and stealing it when there is
                // nothing to accept would trap the keyboard.
                if (e.key === "Tab" && suggestion && !e.shiftKey) {
                  e.preventDefault();
                  void acceptSuggestion();
                  return;
                }
                // Up/Down recall the messages you sent. Only with a plain,
                // collapsed caret: Shift+Up is a selection, Alt/Meta+Up is the
                // platform's own word/document jump, and a caret mid-message
                // must still move a line at a time.
                const plain = !e.shiftKey && !e.altKey && !e.metaKey && !e.ctrlKey;
                const el = e.currentTarget;
                const collapsed = el.selectionStart === el.selectionEnd;
                if (!plain || !collapsed) return;
                if (e.key === "ArrowUp" && caretOnFirstLine(input, el.selectionStart)) {
                  const back = recallOlder(history, input);
                  if (!back) return; // nothing older — leave the key alone
                  e.preventDefault();
                  setHistory(back.state);
                  showRecalled(back.value);
                } else if (e.key === "ArrowDown" && caretOnLastLine(input, el.selectionStart)) {
                  const forward = recallNewer(history);
                  if (!forward) return;
                  e.preventDefault();
                  setHistory(forward.state);
                  showRecalled(forward.value);
                }
              }}
              rows={1}
              placeholder={seedPlaceholder ?? "Ask or tell me to do something… (Shift+Enter for a new line)"}
              title="Enter sends, Shift+Enter starts a new line, ↑ and ↓ bring back what you sent before"
              // text-base (16px) on mobile so iOS Safari doesn't auto-zoom the
              // page on focus (any input <16px triggers the zoom, which then
              // strands you zoomed-in + cut off). sm:text-sm keeps the desktop look.
              className="flex-1 resize-none px-3 py-2 text-base sm:text-sm rounded-lg border border-line dark:border-slate-600 bg-surface dark:bg-slate-900 text-content dark:text-mortar-200 leading-relaxed"
            />
            <button
              title="Send"
              type="button"
              onClick={() => void send()}
              disabled={(!input.trim() && !documentFile) || busy}
              className="h-9 w-9 shrink-0 rounded-md bg-cobble-600 hover:bg-cobble-700 text-white flex items-center justify-center transition disabled:opacity-50"
              aria-label="Send"
            >
              <Send size={16} />
            </button>
            </div>
          </div>
    </RailTabContent>
  );
}
