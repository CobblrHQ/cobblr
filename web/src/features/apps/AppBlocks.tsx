// How each block of a workspace app is drawn, for every page that shows one: the
// player, a wall screen, a record opened in an app, and the app's settings.
import { errorSentence, productName } from "@cobblr/platform-web";
import { appInvokeRequest } from "../../lib/app-invoke";
import { useViewData } from "../../lib/useViewData";
import { ViewMore } from "../../components/ViewMore";
import { lazy, Suspense, useEffect, useMemo, useRef, useState } from "react";
import { Link, useLocation, useParams } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, Plus, ScanLine } from "lucide-react";
import { MarkdownText, sendUpload } from "@cobblr/platform-web";
import { useRunAction, undoStepsOf, AskBeforeRun, type Asking, EntityActionsBar, EntityThumb, useToast } from "@cobblr/platform-web";
import { NewPartDialog, InventoryProvider } from "@cobblr/inventory/ui";
import { api, getToken, type AppBlock, type AppTheme, type WorkspaceApp } from "../../lib/api";
import { frameDocUrl } from "../../lib/frame-doc";
import { CODE_WAITING_SENTENCE, VIEW_GONE_HELP, VIEW_GONE_SENTENCE, viewIsGone } from "../../lib/view-gone";
import { createCapabilityForKind } from "@cobblr/platform-contract/create-capability";
import { askBeforePress, pressAnswersToArgs } from "@cobblr/platform-contract/action-args";
import { statValue } from "@cobblr/platform-contract/stat-value";
import { AskForItButton } from "../../components/AskForItButton";
import { AppEditForm } from "../../components/AppEditForm";
import { SourceBlock } from "../../components/AppSourceBlocks";
import type { AppSourceListing } from "@cobblr/platform-contract/app-sources";
import { readSourceForApp, sourceMethodsScript } from "../../lib/app-source-bridge";
import { type AppPageFacts } from "../../lib/app-page";
import { keepAppToken } from "../../lib/app-token";
import { keepTrying } from "../../lib/keep-trying";
import { type WallHandles } from "../../components/AppFullDisplay";
import { readScanAsk, scanDoor, type AppScanAnswer, type AppScanAsk } from "../../lib/app-scan";
// Per-surface theme → CSS variables. Shared with the member portal so the
// launcher can wear the same brand. See web/src/lib/appTheme.ts.
import { accentStyle, btnStyle, cardStyle, CUSTOM_FONT_FAMILY, customFontUrl, FONT_STACKS, fontFaceCss, mutedStyle, proseStyle, textStyle } from "../../lib/appTheme";
import { withArticle } from "@cobblr/platform-contract/plural";
import { useCapabilitiesFor } from "../../lib/can";
import { useAppScreen } from "../../lib/app-screen";

interface Caps {
  role: string;
  /** The server's answer to "holds every capability implicitly" — the
   *  admin tier, by rank. Read, never re-derived from the role name. */
  all: boolean;
  grants: string[];
}
/** Can the viewer perform an action? The admin tier always; else an
 *  explicit grant. Reads the server's requireCapability answer so the
 *  worker app only shows affordances the member can actually use. */
function canDo(caps: Caps | undefined, actionId: string | undefined): boolean {
  if (!actionId) return false;
  if (!caps) return false;
  return caps.all || caps.grants.includes(actionId);
}
/** Per-kind create dialog. The capability behind it is the contract's answer
 *  (create-capability.ts), the same one the portal and the scan inbox read. */

// The camera and its decoder come with the first scan an app asks for.
const AppScanSheet = lazy(() => import("../../components/AppScanSheet"));

const noContactYet = () => `No contact with ${productName()} yet. Trying again.`;

/** How a block is drawn on a full screen: its frame's touches, and whether it takes the room there is. */
export interface WallDraw extends WallHandles {
  fills: "alone" | "beside" | null;
}

/** Who wrote this version of the app, and, when an assistant wrote custom code
 *  the owner has not allowed yet, the owner's one tap (#9920). Everyone else
 *  sees the app's custom blocks say they are waiting; this is the owner's side
 *  of it. Nothing here when a person wrote the app and nothing waits. */
export function AppCodeNotice({ slug, appSlug, app, theme, onChanged }: { slug: string; appSlug: string; app: WorkspaceApp; theme?: AppTheme | null; onChanged?: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const wrote = app.authored_by && app.authored_by.kind !== "person" ? app.authored_by_words : null;
  const held = app.code?.held === true;
  if (!wrote && !held) return null;
  async function allow() {
    setBusy(true);
    try {
      await api.allowAppCode(slug, appSlug);
      await qc.invalidateQueries({ queryKey: ["app", slug, appSlug] });
      onChanged?.();
      toast.success("This app's custom code now runs for everyone.");
    } catch (e) {
      toast.error(errorSentence(e, "Couldn't allow it."));
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="text-xs space-y-2" style={mutedStyle(theme)} data-testid="app-authorship">
      {wrote && <p>Written by {wrote}{app.authored_at ? ` on ${new Date(app.authored_at).toLocaleDateString()}` : ""}.</p>}
      {held && !app.code?.runs_for_you && <p data-testid="app-code-waiting">{CODE_WAITING_SENTENCE}.</p>}
      {held && app.code?.runs_for_you && (
        <div className="rounded-lg border border-line dark:border-slate-700 bg-surface dark:bg-slate-900 p-3 space-y-2" style={cardStyle(theme)} data-testid="app-code-held">
          <p>
            {app.code.can_allow
              ? "This app's custom code was written by an assistant. It runs only for you until you allow it for everyone else."
              : "This app's custom code was written by an assistant. It runs only for you, and nobody else is in this workspace yet."}
          </p>
          {/* GATED-BY: the server's own answer (app.code.can_allow: the owner, with others waiting); the route asks for the owner and a person */}
          {app.code.can_allow && (
            <button
              type="button"
              disabled={busy}
              onClick={() => void allow()}
              className="min-h-11 inline-flex items-center gap-1 px-3 rounded-md text-sm bg-cobble-600 text-white disabled:opacity-60"
              style={btnStyle(theme)}
              data-testid="app-allow-code"
            >
              <Check size={14} aria-hidden /> Allow for everyone
            </button>
          )}
        </div>
      )}
    </div>
  );
}

/** What a block adds or changes for a person has nobody to do it for on a
 *  wall screen, which is no one (#10295). */
const NOT_ON_A_SCREEN: ReadonlySet<AppBlock["type"]> = new Set(["form", "action", "scan"]);

export function BlockRenderer({
  slug,
  appSlug,
  page,
  block,
  caps,
  theme,
  codeRuns,
  wall,
}: {
  slug: string;
  appSlug: string;
  page: AppPageFacts | null;
  block: AppBlock;
  caps?: Caps;
  theme?: AppTheme | null;
  /** The app's custom code may run for this viewer (it is not held for the owner). */
  codeRuns: boolean;
  wall: WallDraw | null;
}) {
  const screen = useAppScreen();
  if (screen && NOT_ON_A_SCREEN.has(block.type)) return null;
  switch (block.type) {
    case "view":
      return (
        <ViewBlock
          slug={slug}
          appSlug={appSlug}
          viewId={block.view_id}
          title={block.title}
          theme={theme}
        />
      );
    case "stat":
      return (
        <StatBlock
          slug={slug}
          viewId={block.view_id}
          agg={block.agg}
          field={block.field}
          times={block.times}
          label={block.label}
          theme={theme}
        />
      );
    case "markdown":
      return (
        <div
          className="rounded-xl border border-line dark:border-slate-700 bg-surface dark:bg-slate-900 p-5"
          style={cardStyle(theme)}
        >
          <div
            className="prose prose-sm dark:prose-invert max-w-none text-content dark:text-mortar-100"
            style={proseStyle(theme)}
          >
            <MarkdownText>{block.body}</MarkdownText>
          </div>
        </div>
      );
    case "form":
      return <FormBlock slug={slug} kind={block.kind} mode={block.mode} only={block.fields} caps={caps} theme={theme} />;
    case "action":
      return (
        <ActionBlock
          slug={slug}
          actionId={block.action_id}
          label={block.label}
          kind={block.kind}
          caps={caps}
          theme={theme}
        />
      );
    case "record":
      return <RecordView slug={slug} appSlug={appSlug} kind={block.kind} id={block.id_from} />;
    case "scan":
      return <ScanBlock slug={slug} theme={theme} />;
    case "source":
      return <SourceBlock slug={slug} source={block.source} title={block.title} options={block.options} theme={theme} />;
    case "custom":
      // Held code is never started for anyone but the owner: no token is minted for it.
      return codeRuns ? <CustomBlock slug={slug} appSlug={appSlug} html={block.html} height={block.height} theme={theme} page={page} wall={wall} /> : <CodeWaiting theme={theme} />;
    case "custom_waiting":
      return <CodeWaiting theme={theme} />;
    default:
      return null;
  }
}

/** A block whose view is no longer there, said instead of drawn empty (#9923). */
function ViewGone({ theme }: { theme?: AppTheme | null }) {
  return (
    <div className="rounded-lg border border-dashed border-line dark:border-slate-700 p-4 text-sm" style={cardStyle(theme)} role="status" data-testid="block-view-gone">
      <p className="font-medium" style={textStyle(theme)}>{VIEW_GONE_SENTENCE}</p>
      <p className="text-xs mt-1" style={mutedStyle(theme)}>{VIEW_GONE_HELP}</p>
    </div>
  );
}

/** Custom code that is held for the owner: nothing runs, and the block says why. */
function CodeWaiting({ theme }: { theme?: AppTheme | null }) {
  return (
    <div className="rounded-lg border border-dashed border-line dark:border-slate-700 p-4 text-sm" style={cardStyle(theme)} role="status" data-testid="block-code-waiting">
      <p style={mutedStyle(theme)}>{CODE_WAITING_SENTENCE}</p>
    </div>
  );
}

function ViewBlock({
  slug,
  appSlug,
  viewId,
  title,
  theme,
}: {
  slug: string;
  appSlug: string;
  viewId: string;
  title?: string;
  theme?: AppTheme | null;
}) {
  // A block knows its view, not the view's kind (null): any action re-reads
  // it. Every record, and the rest offered when the view is huge: a hard 100
  // cut the list off with nothing to say so.
  const view = useViewData(slug, viewId, null, { enabled: !!viewId });
  const { page } = useParams<{ page?: string }>();
  const { search } = useLocation();
  if (viewIsGone(view.error)) return <ViewGone theme={theme} />;
  return (
    <div className="space-y-2">
      {title && (
        <h2 className="text-sm font-medium text-content dark:text-mortar-200" style={textStyle(theme)}>{title}</h2>
      )}
      {view.isLoading && <div className="text-xs text-faint italic">Loading…</div>}
      {!view.isLoading && view.items.length === 0 && (
        <div className="text-xs text-faint italic py-4">No items.</div>
      )}
      {view.items.length > 0 && (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
          {view.items.map((item) => (
            <Link
              key={`${item.kind}:${item.id}`}
              to={`/portal/${slug}/app/${appSlug}/r/${encodeURIComponent(item.kind)}/${encodeURIComponent(item.id)}`}
              state={{ appPage: page, appSearch: search }}
              className="rounded-lg border border-line dark:border-slate-700 bg-surface dark:bg-slate-900 p-3 flex items-center gap-3 hover:border-accent dark:hover:border-cobble-600 transition"
              style={cardStyle(theme)}
            >
              <EntityThumb src={item.image_path ?? null} alt={item.title} size={48} />
              <div className="min-w-0 flex-1">
                <div className="text-sm font-medium text-content dark:text-mortar-100 truncate" style={textStyle(theme)}>
                  {item.title}
                </div>
                {item.subtitle && (
                  <div className="text-[10px] uppercase tracking-widest text-faint truncate" style={mutedStyle(theme)}>
                    {item.subtitle}
                  </div>
                )}
              </div>
            </Link>
          ))}
        </div>
      )}
      <ViewMore data={view} />
    </div>
  );
}

function StatBlock({
  slug,
  viewId,
  agg,
  field,
  times,
  label,
  theme,
}: {
  slug: string;
  viewId: string;
  agg: "count" | "sum";
  field?: string;
  times?: string;
  label?: string;
  theme?: AppTheme | null;
}) {
  // Every record: a count is the view's total, never the length of a page
  // (a 500-row page made a count stop at 500), and a sum adds every one.
  const data = useViewData(slug, viewId, null, { enabled: !!viewId });
  if (viewIsGone(data.error)) return <ViewGone theme={theme} />;
  const items = data.items;
  let value: number | null = null;
  // Past the server's walk a count may not be known and a sum covers only
  // what arrived: shown with a "+", a floor, never passed off as the figure.
  let floor = !data.complete;
  if (!data.isLoading) {
    if (agg === "count") {
      value = data.total ?? items.length;
      floor = data.total === null;
    } else {
      value = statValue(items as Parameters<typeof statValue>[0], { agg, field, times });
    }
  }
  return (
    <div className="rounded-xl border border-line dark:border-slate-700 bg-surface dark:bg-slate-900 p-4 inline-flex flex-col min-w-[8rem]" style={cardStyle(theme)}>
      <span className="text-2xl font-bold text-content dark:text-mortar-100 tabular-nums" style={accentStyle(theme)}>
        {value === null ? "…" : `${value.toLocaleString()}${floor ? "+" : ""}`}
      </span>
      <span className="text-[10px] uppercase tracking-widest text-faint mt-0.5" style={mutedStyle(theme)}>
        {label ?? (agg === "count" ? "count" : `sum ${field ?? ""}${times ? ` × ${times}` : ""}`)}
      </span>
    </div>
  );
}

// ── Interactive blocks ───────────────────────────────────────────

/** Create-a-record. Reuses the per-kind portal create dialog (same
 *  registry as PortalViewPage). Hidden unless the member holds the
 *  kind's create capability — the server enforces it regardless. */
function FormBlock({
  slug,
  kind,
  mode,
  only,
  caps,
  theme,
}: {
  slug: string;
  kind: string;
  mode: "create" | "edit";
  only?: string[];
  caps?: Caps;
  theme?: AppTheme | null;
}) {
  const [open, setOpen] = useState(false);
  const qc = useQueryClient();
  const createCap = createCapabilityForKind(kind) ?? undefined;
  if (mode === "edit") return <AppEditForm slug={slug} kind={kind} only={only} theme={theme} />;
  const label = kind.split(":")[1] ?? kind;
  // A create the member may not do yet is offered as an ask, in the block's
  // place, rather than the block vanishing (#3073).
  if (!canDo(caps, createCap)) {
    return createCap && caps ? (
      <AskForItButton slug={slug} remedies={[{ kind: "capability", key: createCap }]} doing="Adding here" subject={`Add ${withArticle(label)}`} label={`Ask to add ${withArticle(label)}`} />
    ) : null;
  }
  return (
    <div>
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="inline-flex items-center gap-1.5 rounded-md bg-slate-700 hover:bg-slate-600 text-mortar-50 text-sm font-medium px-3 py-1.5 transition"
        style={btnStyle(theme)}
      >
        <Plus size={14} /> New {label}
      </button>
      {open && kind === "inventory:part" && (
        <InventoryProvider orgSlug={slug} getToken={getToken}>
          <NewPartDialog
            onClose={() => setOpen(false)}
            onCreated={() => {
              setOpen(false);
              void qc.invalidateQueries({ queryKey: ["app-view-data", slug] });
              void qc.invalidateQueries({ queryKey: ["app-stat-data", slug] });
            }}
          />
        </InventoryProvider>
      )}
    </div>
  );
}

/** A capability-gated button that invokes a platform action. Standalone
 *  (no record) — for workspace-level actions; per-record actions live
 *  on the record view's EntityActionsBar. Hidden unless the member
 *  holds the capability; the server enforces it on invoke too. */
function ActionBlock({
  slug,
  actionId,
  label,
  kind,
  caps,
  theme,
}: {
  slug: string;
  actionId: string;
  label?: string;
  kind?: string;
  caps?: Caps;
  theme?: AppTheme | null;
}) {
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const [asking, setAsking] = useState<Asking | null>(null);
  // Through the one door (platform-web run-action), so the blocks on this
  // page re-read when the action is done.
  // PRESS-ARGS: the press below asks askBeforePress's questions itself before it runs.
  const runAction = useRunAction();
  // The action's arguments, so one it requires is asked for before it runs
  // rather than refused by the door (#3865).
  const { data: listed } = useQuery({
    queryKey: ["platform-actions", slug, kind ?? ""],
    queryFn: () => api.listActions(slug, kind!),
    enabled: !!kind,
    staleTime: 60_000,
  });
  if (!canDo(caps, actionId)) return null;
  const go = async (args?: Record<string, unknown>) => {
    setBusy(true);
    try {
      // The door offers the action's Undo, saying it ran, when there is one.
      await runAction({ actionId, entityKind: kind ?? "", entityId: "", ...(args && Object.keys(args).length ? { args } : {}) }, { done: `${label ?? actionId} ran.` }).then((r) => {
        if (!undoStepsOf(r.undo).length) toast.success(`${label ?? actionId} ran.`);
      });
    } catch (e) {
      toast.error(errorSentence(e, "Action failed."));
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
    <AskBeforeRun asking={asking} />
    <button
      type="button"
      disabled={busy}
      onClick={() => {
        const schema = listed?.items.find((a) => a.id === actionId)?.args_schema ?? null;
        const ask = askBeforePress(schema, {});
        if (ask.length === 0) return void go();
        setAsking({
          label: label ?? actionId,
          ask,
          submit: (answers) => {
            setAsking(null);
            void go(pressAnswersToArgs(ask, answers));
          },
          cancel: () => setAsking(null),
        });
      }}
      className="inline-flex items-center gap-1.5 rounded-md border border-line dark:border-slate-700 text-content dark:text-mortar-100 hover:bg-subtle dark:hover:bg-slate-800 text-sm font-medium px-3 py-1.5 transition disabled:opacity-50"
      style={theme ? { borderColor: "var(--app-border)", color: "var(--app-text)", borderRadius: "var(--app-radius)" } : undefined}
    >
      {label ?? actionId}
    </button>
    </>
  );
}

/** Scan entry point — links to the workspace scanner. */
function ScanBlock({ slug, theme }: { slug: string; theme?: AppTheme | null }) {
  void slug;
  return (
    <Link
      to="/scan"
      className="inline-flex items-center gap-1.5 rounded-md bg-cobble-600 hover:bg-cobble-700 text-white text-sm font-medium px-3 py-1.5 transition"
      style={btnStyle(theme)}
    >
      <ScanLine size={16} /> Scan an item
    </Link>
  );
}

/** A single record + its capability-gated actions (EntityActionsBar).
 *  The fields shown are already H2-scoped by the resolver, so a worker
 *  sees only what their capabilities allow. Used both as a `record`
 *  block and as the target of a clicked view row (AppRecordPage). */
export function RecordView({
  slug,
  appSlug,
  kind,
  id,
}: {
  slug: string;
  appSlug: string;
  kind: string;
  id: string;
}) {
  void appSlug;
  const ent = useQuery({
    queryKey: ["app-record", slug, kind, id],
    queryFn: () => api.lookupEntity(slug, kind, id),
    enabled: !!kind && !!id,
  });
  // Capability-aware actions: hide capability-gated actions the member
  // doesn't hold, so a worker never sees a button that 403s. owner/admin
  // see everything (the server enforces invoke regardless). Non-gated
  // actions always show.
  const caps = useCapabilitiesFor(slug);
  const screen = useAppScreen();
  const grantable = useQuery({
    queryKey: ["grantable-actions", slug],
    queryFn: () => api.listGrantableActions(slug),
    enabled: !!slug && !screen,
  });
  const isPriv = caps?.all === true;
  const held = new Set(caps?.grants ?? []);
  const excludeActionIds = isPriv
    ? undefined
    : (grantable.data?.items ?? [])
        .map((g) => g.action_id)
        .filter((aid) => !held.has(aid));
  if (ent.isLoading)
    return <div className="text-xs text-faint italic">Loading…</div>;
  if (!ent.data)
    return <div className="text-sm text-muted italic py-4">Record not found.</div>;
  const fields = Object.entries(ent.data.fields ?? {}).filter(
    ([k]) => !k.startsWith("_") && k !== "metadata",
  );
  return (
    <div className="rounded-xl border border-line dark:border-slate-700 bg-surface dark:bg-slate-900 p-5 space-y-4">
      <div className="flex items-start gap-3">
        <EntityThumb src={ent.data.image_path ?? null} alt={ent.data.title} size={64} />
        <div className="min-w-0">
          <h2 className="text-lg font-semibold text-content dark:text-mortar-100">
            {ent.data.title}
          </h2>
          {ent.data.subtitle && (
            <div className="text-[10px] uppercase tracking-widest text-faint">
              {ent.data.subtitle}
            </div>
          )}
        </div>
      </div>
      {!screen && <EntityActionsBar entityKind={kind} entityId={id} entityLabel={ent.data.title} excludeActionIds={excludeActionIds} />}
      {fields.length > 0 && (
        <dl className="grid grid-cols-2 gap-x-4 gap-y-2 text-sm">
          {fields.map(([k, v]) => (
            <div key={k} className="min-w-0">
              <dt className="text-[10px] uppercase tracking-widest text-faint">
                {k}
              </dt>
              <dd className="text-content dark:text-mortar-100 truncate">
                {v === null || v === undefined || v === "" ? "—" : String(v)}
              </dd>
            </div>
          ))}
        </dl>
      )}
    </div>
  );
}

// The SDK injected into every Tier-B custom bundle. Every call is a
// postMessage round-trip the App Player mediates with the capability-
// scoped token — the bundle never holds a token nor touches the API
// directly, and the Player + server clamp restrict it to H2-scoped reads
// and capability-gated actions. Surface:
//   cobblr.get(path)                 — raw allowlisted GET
//   cobblr.viewData(viewId,{limit})  — a saved view's rows (H2-scoped) → []
//   cobblr.entity(kind,id)           — one entity (H2-scoped)
//   cobblr.me()                      — { role, grants } for the viewer
//   cobblr.can(actionId)             — bool: may the viewer run this action
//   cobblr.invoke(id,{entityKind,entityId,args,photo}) / cobblr.action(…) — a write;
//                                    `photo` (an image Blob) travels with it as the action's document
//   cobblr.mount(el, loader, render) — loading/error boilerplate, done once
//   cobblr.source(name, args)        — a data source a module or the kernel declares an app
//                                    may read (app-sources); the typed methods below are
//                                    this with the name filled in: cobblr.floor(),
//                                    cobblr.printHistory({days, printer}), cobblr.activity({module,
//                                    kind, limit}), cobblr.attention(), cobblr.cameraFrame(printer)
//                                    (a data URL, or null). A read the viewer may not make rejects
//                                    with a sentence saying so, and err.code "no-access".
//   cobblr.scan({kinds, prompt})     — the Player opens the camera over the app, after a tap in it, and answers
//                                    { status: "record", record: { kind, id, title } }, { status: "code", code } or
//                                    { status: "cancelled" }. The app never gets the camera or a picture.
//   cobblr.page()                    — { slug, title, index, pages } of the app's page this block is on
//   cobblr.questions()               — the machines' open questions → [{id, machine, sentence, detail,
//                                    picture, answers:[{id,label,colour,effect,allowed}], urgency, valid_until}]
//   cobblr.answer(id, answerId)      — answer one, on a paired wall screen whose owner lets it; counts once,
//                                    and a second answer rejects saying who was first
//   cobblr.onQuestions(fn)           — fn(questions) now and whenever one comes or goes; returns a stop
// escape-not-a-layer: this runs in the app's own frame and only tells the Player, whose top layer answers it.
const SDK_SCRIPT = `<script>(function(){
var pending={},seq=0;
window.addEventListener("message",function(e){var m=e.data;if(!m||m.type!=="cobblr:result")return;var p=pending[m.id];if(!p)return;delete pending[m.id];if(m.ok)p.resolve(m.data);else{var er=new Error(m.error||"request failed");if(m.code)er.code=m.code;p.reject(er);}});
function send(type,payload){return new Promise(function(res,rej){var id=++seq;pending[id]={resolve:res,reject:rej};var msg={type:type,id:id};if(payload)for(var k in payload)msg[k]=payload[k];parent.postMessage(msg,"*");});}
var seen=0;function touched(){var n=Date.now();if(n-seen>5000){seen=n;parent.postMessage({type:"cobblr:touched"},"*");}}
window.addEventListener("pointerdown",touched,true);
window.addEventListener("keydown",function(e){touched();if(e.key==="Escape"&&!e.defaultPrevented)parent.postMessage({type:"cobblr:escape"},"*");});
parent.postMessage({type:"cobblr:hello"},"*");
function fetchPath(path){return send("cobblr:fetch",{path:path});}
function invoke(actionId,opts){opts=opts||{};return send("cobblr:invoke",{actionId:actionId,entityKind:opts.entityKind||"",entityId:opts.entityId||"",args:opts.args||null,photo:opts.photo||null,photoName:opts.photoName||null});}
function qs(o){if(!o)return"";var s=[];for(var k in o){if(o[k]!=null)s.push(encodeURIComponent(k)+"="+encodeURIComponent(o[k]));}return s.length?"?"+s.join("&"):"";}
window.cobblr={
get:fetchPath,
viewData:function(viewId,opts){return fetchPath("/modules/core-views/views/"+encodeURIComponent(viewId)+"/data"+qs(opts)).then(function(r){return (r&&r.items)||[];});},
entity:function(kind,id){return fetchPath("/entities/"+encodeURIComponent(kind)+"/"+encodeURIComponent(id));},
me:function(){return fetchPath("/me/capabilities");},
page:function(){return send("cobblr:page");},
scan:function(o){o=o||{};return send("cobblr:scan",{args:{kinds:o.kinds,prompt:o.prompt}});},
can:function(actionId){return window.cobblr.me().then(function(c){return !!c&&(c.all===true||((c.grants||[]).indexOf(actionId)>=0));});},
invoke:invoke,
action:invoke,
source:function(name,args){return send("cobblr:source",{source:name,args:args||{}});},
sources:function(){return send("cobblr:source",{list:true});},
questions:function(){return send("cobblr:questions");},
answer:function(id,choice){return send("cobblr:answer",{questionId:id,answerId:choice});},
onQuestions:function(fn){var last=null;function look(){return window.cobblr.questions().then(function(q){var now=JSON.stringify(q);if(now===last)return;last=now;fn(q);},function(){});}
function heard(e){if(e.source===parent&&e.data&&e.data.type==="cobblr:questions")look();}
window.addEventListener("message",heard);var t=setInterval(look,15000);look();return function(){window.removeEventListener("message",heard);clearInterval(t);};},
image:function(path){if(!path)return Promise.resolve(null);return send("cobblr:image",{path:path}).then(function(r){return (r&&r.dataUrl)||null;}).catch(function(){return null;});},
appLoad:function(key){return send("cobblr:appdata",{op:"load",key:key}).then(function(r){return r?r.value:null;});},
appSave:function(key,value,options){var payload={op:"save",key:key,value:value};if(options&&Object.prototype.hasOwnProperty.call(options,"opened"))payload.opened=options.opened;return send("cobblr:appdata",payload);},
mount:function(target,loader,render){var el=typeof target==="string"?document.querySelector(target):target;if(!el)return Promise.resolve();el.textContent="Loading\\u2026";return Promise.resolve().then(loader).then(function(data){el.innerHTML="";render(el,data);}).catch(function(err){el.textContent="\\u26a0 "+((err&&err.message)||err);});}
};
})();</script>`;

/** A block that says "fill", on an ordinary page: what the screen has under Cobblr's header and the app's title. */
const FILLS_THE_PAGE = "max(320px, calc(100dvh - 13rem))";
const FRAME_HELLO_MS = 20_000;
/** One camera, whatever number of blocks ask for it: the block that has it, by its frame's ref. */
let scanBy: object | null = null;

/** Tier B — a custom, author/AI-written frontend bundle rendered in a
 *  SANDBOXED iframe (opaque origin: it can't read the parent's session
 *  token or storage). It never gets a token: it requests reads via
 *  postMessage, and this Player mediates them with a short-lived,
 *  capability-scoped token — GET-only, scoped to this org's API. So the
 *  untrusted code can't steal the session, can't write, can't leave the
 *  org, and can't see anything the member's capabilities + H2 disallow. */
// Exported for the app editor's live preview (B3): the SAME sandbox +
// mediated bridge the player uses, so the preview IS the real thing, not a
// lookalike. Token mints once per mount — the editor keys remounts off a
// refresh button rather than every keystroke.
export function CustomBlock({
  slug,
  appSlug,
  html,
  height,
  theme,
  page = null,
  wall = null,
}: {
  slug: string;
  appSlug: string;
  html: string;
  height?: number | "fill";
  theme?: AppTheme | null;
  /** Given on a full screen (#10294). */
  wall?: WallDraw | null;
  /** The app's page this block is on, for `cobblr.page()`. */
  page?: AppPageFacts | null;
}) {
  const pageRef = useRef(page);
  pageRef.current = page;
  const wallRef = useRef(wall);
  wallRef.current = wall;
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const [scan, setScan] = useState<{ ask: AppScanAsk; waitForTap: boolean; answer: (a: AppScanAnswer) => void } | null>(null);
  /** Let go with the answer, with a new frame, and with the block: a wall runs for weeks, and a camera never let go
   *  is "busy" to every later tap. */
  const endScan = useRef(() => {
    if (scanBy === iframeRef) scanBy = null;
    setScan(null);
  });
  useEffect(() => endScan.current, []);
  /** Cobblr did not answer while the block was starting; it is asked again. */
  const [waiting, setWaiting] = useState(false);
  const [ready, setReady] = useState(false);
  // A token the app could not get is said, never an endless Loading: a guest's
  // app sat there behind a sheet about something they had not done (#6044).
  const [startError, setStartError] = useState<string | null>(null);
  // What this workspace lets an app read beyond records (app-sources): the
  // bridge binds `cobblr.source(name)` against it and the typed methods are
  // made from it. A list that cannot be read leaves the bridge without them.
  const [sources, setSources] = useState<AppSourceListing[]>([]);
  const sourcesRef = useRef<AppSourceListing[]>([]);
  const [sourcesRead, setSourcesRead] = useState(false);
  // On a wall screen the Player holds the screen's own token: no person is
  // here to mint one for. The code never sees it, as it never sees the other.
  const screen = useAppScreen();
  const screenRef = useRef(screen);
  screenRef.current = screen;
  const screenToken = screen?.token ?? null;
  const token = useMemo(() => keepAppToken(async () => (screenToken ? { token: screenToken } : api.mintAppToken(slug, appSlug))), [slug, appSlug, screenToken]);

  useEffect(() => {
    let alive = true;
    const asked = keepTrying(() => api.listAppSources(slug), { onWait: () => setWaiting(true) });
    asked.answer
      .then((r) => {
        if (!alive) return;
        sourcesRef.current = r.items;
        setSources(r.items);
      })
      .catch(() => {})
      .finally(() => { if (alive) setSourcesRead(true); });
    return () => { alive = false; asked.stop(); };
  }, [slug]);

  useEffect(() => {
    let alive = true;
    setStartError(null);
    const asked = keepTrying(() => token.get(), { onWait: () => setWaiting(true) });
    asked.answer
      .then(() => {
        if (alive) setReady(true); // only render the iframe once the token's in hand
      })
      .catch((e: unknown) => {
        if (alive) setStartError(errorSentence(e, "This app could not start."));
      });
    return () => { alive = false; asked.stop(); };
  }, [token]);

  const heard = useRef(false);
  useEffect(() => {
    const appFetch = (url: string, init: RequestInit = {}) =>
      token.call((t) => {
        const headers = new Headers(init.headers);
        headers.set("authorization", `Bearer ${t}`);
        return fetch(url, { ...init, headers });
      });
    function onMsg(e: MessageEvent) {
      const ifr = iframeRef.current;
      if (!ifr || e.source !== ifr.contentWindow) return; // only our iframe
      const m = e.data as {
        type?: string;
        id?: number;
        path?: string;
        actionId?: string;
        entityKind?: string;
        entityId?: string;
        args?: Record<string, unknown>;
        photo?: unknown;
        photoName?: unknown;
        op?: string;
        key?: string;
        value?: unknown;
        opened?: unknown;
        source?: string;
        list?: boolean;
        questionId?: unknown;
        answerId?: unknown;
      };
      if (m?.type === "cobblr:hello") { heard.current = true; return; }
      if (m?.type === "cobblr:touched") return void wallRef.current?.touched();
      if (m?.type === "cobblr:escape") {
        // As if pressed on the page: the layer on top answers, a scan sheet before the full screen under it.
        if (wallRef.current) document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
        return;
      }
      if (m?.type === "cobblr:scan") {
        const say = (payload: Record<string, unknown>) => ifr.contentWindow?.postMessage({ type: "cobblr:result", id: m.id, ...payload }, "*");
        const asked = readScanAsk(m.args);
        if (!asked.ok) return void say({ ok: false, error: asked.error, code: "bad_request" });
        if (scanBy) return void say({ ok: false, error: "A scan is already open.", code: "busy" });
        const door = scanDoor((navigator as Partial<Pick<Navigator, "userActivation">>).userActivation);
        if (door === "refuse") return void say({ ok: false, error: "Ask for a scan when somebody taps the app.", code: "needs_tap" });
        scanBy = iframeRef;
        setScan({
          ask: asked.ask,
          waitForTap: door === "ask",
          answer: (a) => { endScan.current(); say({ ok: true, data: a }); },
        });
        return;
      }
      const KNOWN = ["cobblr:fetch", "cobblr:invoke", "cobblr:image", "cobblr:appdata", "cobblr:source", "cobblr:page", "cobblr:questions", "cobblr:answer"];
      if (!m || !m.type || !KNOWN.includes(m.type)) return;
      const reply = (payload: Record<string, unknown>) =>
        ifr.contentWindow?.postMessage({ type: "cobblr:result", id: m.id, ...payload }, "*");
      if (m.type === "cobblr:page") return void reply({ ok: true, data: pageRef.current });
      void (async () => {
        try {
          if (m.type === "cobblr:fetch") {
            // READS — the bundle sends an ORG-RELATIVE path; we force the
            // org prefix (can't leave the workspace) AND restrict to
            // H2-SCOPED surfaces only (saved-view data + the entity
            // resolver). Raw module APIs aren't field-scoped, so they're
            // blocked — custom code can only read what the member may
            // see (parts, not prices), as the member, GET-only.
            const rel = m.path ?? "";
            const allowed =
              rel.startsWith("/modules/core-views/views") ||
              rel.startsWith("/entities/") ||
              rel.startsWith("/entity-kinds") ||
              rel === "/me/capabilities";
            if (typeof rel !== "string" || !rel.startsWith("/") || rel.includes("..") || !allowed) {
              reply({ ok: false, error: "request not permitted" });
              return;
            }
            const res = await appFetch(`/api/v1/orgs/${slug}${rel}`);
            const data = await res.json().catch(() => null);
            reply({ ok: res.ok, data, error: res.ok ? undefined : "request failed" });
          } else if (m.type === "cobblr:source") {
            // DECLARED SOURCES: a read of something a module or the kernel
            // declares an app may read (the floor, activity, what needs the
            // owner). The Player reads its route as the viewer with the scoped
            // token, GET only, and a read the viewer may not make comes back as
            // a sentence saying so. The server's allowlist is the same registry.
            if (m.list) {
              reply({ ok: true, data: sourcesRef.current.map((s) => ({ source: s.source, label: s.label, description: s.description, method: s.method ?? null, enabled: s.enabled })) });
            } else {
              const read = await readSourceForApp({ slug, doFetch: appFetch, sources: sourcesRef.current, name: String(m.source ?? ""), args: m.args });
              reply(read.ok ? { ok: true, data: read.data } : { ok: false, error: read.error, code: read.code });
            }
          } else if (m.type === "cobblr:questions") {
            // THE ROOM'S OPEN QUESTIONS (#10300): the wall screen's own list says
            // what it may answer; a person's app only reads them.
            if (screenRef.current) {
              reply(await screenRef.current.questions());
              return;
            }
            const res = await appFetch(`/api/v1/orgs/${slug}/app-screens/questions`);
            const data = (await res.json().catch(() => null)) as { items?: unknown; error?: { message?: string } } | null;
            reply({ ok: res.ok, data: data?.items, error: res.ok ? undefined : (data?.error?.message ?? "Could not read the questions.") });
          } else if (m.type === "cobblr:answer") {
            const on = screenRef.current;
            reply(on ? await on.answer(String(m.questionId ?? ""), String(m.answerId ?? "")) : { ok: false, error: "An app answers only on a paired screen. Answer it where the question shows on your phone.", code: "not_a_screen" });
          } else if (m.type === "cobblr:image") {
            // IMAGE READS — an entity's `image_path` (core-files raw) fetched
            // with the scoped token and returned as a data URL, so a sandboxed
            // app (opaque origin, no token) can render workspace photos. Still
            // member-scoped + read-only; only the core-files raw path is
            // permitted. We normalise off any absolute prefix the entity
            // payload carries, then require it under /modules/core-files/files.
            let rel = (m.path ?? "").replace(/^https?:\/\/[^/]+/, "").replace(/^\/api\/v1\/orgs\/[^/]+/, "");
            if (rel.startsWith("/files/")) rel = "/modules/core-files" + rel;
            if (!rel.startsWith("/modules/core-files/files/") || rel.includes("..")) {
              reply({ ok: false, error: "image not permitted" });
              return;
            }
            const res = await appFetch(`/api/v1/orgs/${slug}${rel}`);
            if (!res.ok) { reply({ ok: false, error: "image fetch failed" }); return; }
            const blob = await res.blob();
            if (blob.size > 8_000_000 || !/^image\//.test(blob.type)) { reply({ ok: false, error: "not an image" }); return; }
            const dataUrl = await new Promise<string>((resolve, reject) => {
              const fr = new FileReader();
              fr.onload = () => resolve(String(fr.result));
              fr.onerror = () => reject(new Error("read failed"));
              fr.readAsDataURL(blob);
            });
            reply({ ok: true, data: { dataUrl } });
          } else if (m.type === "cobblr:appdata") {
            // APP SCRATCHPAD — the app's OWN key/value bag (e.g. saved looks),
            // gated server-side by canOpen(app). Never touches real entities.
            const key = encodeURIComponent(String(m.key ?? ""));
            if (m.op === "save") {
              const res = await appFetch(`/api/v1/orgs/${slug}/modules/core-apps/apps/${appSlug}/data/${key}`, {
                method: "PUT",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ value: m.value ?? null, ...(Object.hasOwn(m, "opened") ? { opened: m.opened } : {}) }),
              });
              const data = await res.json().catch(() => null);
              reply({ ok: res.ok, data, error: res.ok ? undefined : data?.error?.message ?? "Could not save app data. Try again." });
            } else {
              const res = await appFetch(`/api/v1/orgs/${slug}/modules/core-apps/apps/${appSlug}/data/${key}`);
              const data = await res.json().catch(() => null);
              reply({ ok: res.ok, data, error: res.ok ? undefined : "load failed" });
            }
          } else {
            // WRITES — routed through the ONE capability-gated action
            // endpoint. The server's requireCapability(actionId) enforces
            // it as the member, so custom code can only run actions the
            // member is actually granted. No other write path is exposed
            // to the bundle.
            if (typeof m.actionId !== "string" || !m.actionId) {
              reply({ ok: false, error: "actionId required" });
              return;
            }
            if (screenRef.current) {
              reply(await screenRef.current.press({ actionId: m.actionId, entityKind: m.entityKind ?? "", entityId: m.entityId ?? "", args: m.args ?? undefined }));
              return;
            }
            const request = appInvokeRequest(
              { actionId: m.actionId, entityKind: m.entityKind ?? "", entityId: m.entityId ?? "", args: m.args ?? undefined },
              m.photo,
              m.photoName,
            );
            if ("error" in request) {
              reply({ ok: false, error: request.error });
              return;
            }
            // photo-not-kept: the app that sent the photo is answered with the failure and still holds it to send again.
            const url = `/api/v1/orgs/${slug}/actions/invoke`;
            const res = "form" in request
              ? await token.call((t) => sendUpload(url, request.form, { token: t }))
              : await appFetch(url, {
                  method: "POST",
                  headers: { "content-type": "application/json" },
                  body: request.json,
                });
            const data = (await res.json().catch(() => null)) as {
              error?: { message?: string };
            } | null;
            reply({ ok: res.ok, data, error: res.ok ? undefined : (data?.error?.message ?? "action failed") });
          }
        } catch {
          reply({ ok: false, error: "request failed" });
        }
      })();
    }
    window.addEventListener("message", onMsg);
    return () => window.removeEventListener("message", onMsg);
  }, [slug, appSlug, token]);

  // A question came or went: the frame is told to ask again, and nothing more.
  const onQuestions = screen?.onQuestions;
  useEffect(() => onQuestions?.(() => iframeRef.current?.contentWindow?.postMessage({ type: "cobblr:questions" }, "*")), [onQuestions]);

  // SDK first so `cobblr.get` is defined before the author's scripts run.
  // In a themed app, seed the sandbox body with the app's bg + text +
  // font so a custom block coheres by default (no white card, readable
  // text) — the author can still override everything.
  const bodyBg = theme ? (theme.bg ?? "#11223a") : "#ffffff";
  const bodyText = theme ? (theme.text ?? "#f3f6fb") : "#334155";
  const bodyFont = theme && customFontUrl(theme)
    ? `'${CUSTOM_FONT_FAMILY}', system-ui, sans-serif`
    : theme?.font
      ? FONT_STACKS[theme.font]
      : "system-ui,-apple-system,sans-serif";
  const fontFace = fontFaceCss(theme) ?? "";
  const srcDoc = `<!doctype html><html><head><meta charset="utf-8"><style>${fontFace}body{font-family:${bodyFont};margin:0;padding:14px;color:${bodyText};background:${bodyBg};font-size:14px}${height === "fill" ? "html,body{height:100%;box-sizing:border-box}" : ""}</style>${SDK_SCRIPT}${sourceMethodsScript(sources)}</head><body>${html}</body></html>`;
  // FROM A URL, NOT srcdoc (#3300). A srcdoc document inherits this page's
  // Content-Security-Policy, so with `script-src 'self'` enforced the SDK and
  // the author's scripts are both refused and every custom block goes blank.
  // The api hands back a one-shot URL whose RESPONSE carries a sandboxed
  // policy that permits inline script inside that document and nothing else.
  const [frameUrl, setFrameUrl] = useState<string | null>(null);
  const [frameError, setFrameError] = useState(false);
  const [frameTry, setFrameTry] = useState(0);
  // Prepared once there is something to start with: the sources write part of it.
  const canStart = ready && sourcesRead;
  useEffect(() => {
    if (!canStart) return;
    let alive = true;
    setFrameError(false);
    setFrameUrl(null);
    // The new frame never hears the answer to what the old one asked. Here, as the old one goes: once the new one
    // stands it may have asked already.
    endScan.current();
    const asked = keepTrying(() => (screenRef.current ? screenRef.current.frameDoc(srcDoc) : frameDocUrl(srcDoc, "app-block")), { onWait: () => setWaiting(true) });
    asked.answer
      .then((u) => { if (alive) { setWaiting(false); setFrameUrl(u); } })
      .catch(() => alive && setFrameError(true));
    return () => {
      alive = false;
      asked.stop();
    };
  }, [srcDoc, canStart, frameTry]);
  // The frame's own page can fail to load (its address works once, and the network went in between). Nobody is there
  // to see a browser's error page, so a frame that never says hello is made again.
  const onWall = !!wall;
  useEffect(() => {
    if (!onWall || !frameUrl) return;
    heard.current = false;
    const timer = setTimeout(() => { if (!heard.current) setFrameTry((n) => n + 1); }, FRAME_HELLO_MS);
    return () => clearTimeout(timer);
  }, [onWall, frameUrl]);
  const alone = wall?.fills === "alone";
  const frameClass = alone ? "w-full" : theme ? "w-full border" : "w-full rounded-xl border border-line dark:border-slate-700 bg-surface";
  const frameStyle: React.CSSProperties = {
    ...(wall?.fills ? { flex: "1 1 0px", minHeight: 0 } : { height: height === "fill" ? FILLS_THE_PAGE : `${height ?? 360}px` }),
    ...(alone ? { border: 0 } : {}),
    ...(theme ? { background: "var(--app-bg)", ...(alone ? {} : { borderColor: "var(--app-border)", borderRadius: "var(--app-radius)" }) } : {}),
  };
  if (startError)
    return (
      <div role="alert" className={frameClass + " flex items-center justify-center p-4 text-center text-sm text-muted"} style={frameStyle} data-testid="app-start-error">
        This app could not start: {startError}
      </div>
    );
  if (!ready || !sourcesRead || (!frameUrl && !frameError))
    return (
      <div role="status" className={frameClass + " flex items-center justify-center text-xs text-faint italic"} style={frameStyle}>
        {waiting ? noContactYet() : "Loading…"}
      </div>
    );
  if (frameError || !frameUrl)
    return (
      <div className={frameClass + " flex items-center justify-center text-xs text-faint italic"} style={frameStyle}>
        This block could not be prepared.
      </div>
    );
  return (
    <>
    {scan && (
      <Suspense fallback={null}>
        <AppScanSheet slug={slug} ask={scan.ask} waitForTap={scan.waitForTap} frontFirst={onWall} onDone={scan.answer} />
      </Suspense>
    )}
    <iframe
      ref={iframeRef}
      // Kept alongside the response's own `sandbox` policy: two ways of saying
      // opaque origin, so a browser honouring either one is safe.
      sandbox="allow-scripts"
      src={frameUrl}
      title="custom app"
      className={frameClass}
      style={frameStyle}
    />
    </>
  );
}
