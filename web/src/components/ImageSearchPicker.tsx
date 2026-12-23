// ImageSearchPicker — THE "pick a photo from the web" surface for the whole
// app. One component, one behaviour, everywhere an entity needs an image: the
// scan inbox, a machine, a record on a shelf.
//
// What makes it the standard rather than three lookalikes:
//   1. ONE search phrase. Pass `entity` and the SERVER derives it exactly the
//      way the scan inbox does (name + brand + the thing's own fields: an
//      author + media word, a colour) — see deriveImageQuery. A book searches
//      "… Laura Ingalls Wilder book" on its record page, not a bare title that
//      returns farm scenery. Callers should not hand-build phrases.
//   2. The term is PRE-FILLED with what was actually searched, not left blank
//      behind a placeholder — a blank box hides the one piece of information
//      you need in order to improve the search (reported 2026-07-18).
//   3. A FULL-SCREEN viewer, the same one the scan inbox has: the image big on
//      a dark backdrop with the options strip still under it, so you flip
//      between candidates at full size and pick without leaving.
//
// Modes (precedence): `items` (caller supplies a ranked list, e.g. the scan
// inbox's own pipeline) → `entity` (server-derived) → `query` (literal).

import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { AiMark, EntityPhoto, PhotoSourceBadge, SearchInput, SelectableTile, usePasteImage } from "@cobblr/platform-web";
import { Maximize2, Sparkles, X } from "lucide-react";
import { useQuery } from "@tanstack/react-query";
import { api, type ImageOption } from "../lib/api";
import { useActiveOrg } from "../auth/ActiveOrgContext";
import { nextTerm } from "./imageSearchTerm";
import { imageUrlFrom } from "./pastedImage";
import { ImageLightbox } from "./ImageLightbox";
import { shownPictureUrl } from "../lib/rowPictures";

export function ImageSearchPicker({
  phone = false,
  entity,
  query,
  brand,
  items: itemsProp,
  loading: loadingProp,
  onPick,
  onPreview,
  onSearch,
  searchedTerm,
  busy,
  label,
  enabled = true,
  searchable = true,
  onPickBest,
  pickingBest,
  bestUrl,
  currentUrl,
  bestReason,
  compact = false,
  leading,
  leadingLabel,
  onPasteImage,
  throttled: throttledProp,
}: {
  /** STRIP layout: one legible header line (label + search + Pick best) and
   *  then the tiles, instead of a stacked form / caption / grid. Used where the
   *  picker sits BESIDE another strip and the pair has to read as one row -
   *  the scan inbox card, where the stacked form cost about 290px of height
   *  and pushed the card far past the action column beside it. */
  compact?: boolean;
  /** Rendered INSIDE the compact tile row, before the web candidates. The scan
   *  card passes the item's own photos plus a divider, so the two halves are
   *  literally one flex row and one scroll container - matched tile size, one
   *  seam. Two adjacent rows with their own wrappers read as two widgets no
   *  matter how close together they sit. */
  leading?: ReactNode;
  /** Names the leading half. Without it the single header line labels the
   *  whole row "From the web", which is wrong for the tiles before the seam. */
  leadingLabel?: ReactNode;
  /** Derived mode (preferred): the server builds the phrase from this entity. */
  entity?: { kind: string; id: string } | null;
  /** Literal mode: search exactly this. */
  query?: string;
  brand?: string;
  /** Pre-fetched mode: render a caller-supplied ranked list. */
  items?: ImageOption[];
  /** Pre-fetched mode: the caller's search reported the web engine refusing
   *  or unreachable. Rendered as "not answering", never as "nothing found",
   *  which is a claim about the product. */
  throttled?: boolean;
  loading?: boolean;
  /** Called with the chosen image's full-size url, and the address of the copy
   *  the person was looking at (the search engine's thumbnail). The caller
   *  applies it, and keeps the copy shown when the original will not come. */
  onPick: (url: string, shownUrl?: string, found?: { sourcePage?: string; searched?: string }) => void;
  /** When set, a tile click hands the url to the CALLER instead of opening this
   *  component's own full-screen viewer — for a caller that already has one
   *  open (the scan inbox renders this strip inside its lightbox, where a tile
   *  click swaps the enlarged image). Without it, tiles open the viewer here. */
  onPreview?: (url: string) => void;
  /** Pre-fetched mode only: the caller re-runs its own search for this term. */
  onSearch?: (term: string) => void;
  /** Held in the hand: the search box appears only when Search is tapped, and
   *  a tile tap opens the viewer (which offers "Use this image") rather than
   *  picking on the spot, since a thumb lands on the wrong tile more often
   *  than a pointer does. */
  phone?: boolean;
  /** Pre-fetched mode only: the phrase the SERVER actually searched, so the box
   *  shows it here too. Without it the scan inbox's box sat blank — hiding the
   *  one piece of information you need to improve the search, and hiding that a
   *  hinted colour had (or hadn't) reached the query at all. */
  searchedTerm?: string | null;
  /** Disable tiles while the caller is saving the pick. */
  busy?: boolean;
  label?: string;
  enabled?: boolean;
  /** Show the editable search box (default true). */
  searchable?: boolean;
  /** When set, show a "✨ Pick best (AI)" button that asks a vision model to pick
   *  the cleanest catalog shot. The CALLER owns the call (it has the item context
   *  the ranker needs) and reports the result back via bestUrl/bestReason. */
  onPickBest?: (candidates: ImageOption[]) => void;
  /** The AI pick is in flight — the button spins. */
  pickingBest?: boolean;
  /** The URL the AI chose — its tile gets a ring + an "AI pick" badge. */
  bestUrl?: string | null;
  /** The URL that IS the item's catalog picture right now: its tile gets the
   *  accent outline, which follows a new pick (the owner, #2982). None when
   *  the catalog picture is not among these tiles. */
  currentUrl?: string | null;
  /** One short sentence on WHY, shown under the grid. */
  bestReason?: string | null;
  /** An image pasted straight into the search box. The CALLER uploads it and
   *  applies it, because only the caller knows what the picture is FOR (a scan
   *  item's catalog photo, a machine's picture). Without this the box quietly
   *  drops the paste, which is what it did before (reported 2026-09-03). */
  onPasteImage?: (file: File) => void;
}) {
  const { activeSlug } = useActiveOrg();
  const usesProp = itemsProp !== undefined;
  const [term, setTerm] = useState("");
  const [touched, setTouched] = useState(false);
  const [applied, setApplied] = useState("");
  const [viewIdx, setViewIdx] = useState<number | null>(null);
  // A record's last results come back as they were (remembered as links,
  // #4515); pressing Search asks the web again.
  const [fresh, setFresh] = useState(0);

  const fetched = useQuery({
    queryKey: ["image-options", activeSlug, entity?.kind, entity?.id, query, brand, applied, fresh],
    queryFn: () => api.imageOptions(activeSlug, { q: applied || query, brand, entity, fresh: fresh > 0 }),
    // An entity needs no q at all (the server derives it); literal mode does.
    enabled: enabled && !usesProp && !!activeSlug && (!!entity || !!(applied || query || "").trim()),
    staleTime: 5 * 60_000,
  });
  const loading = usesProp ? !!loadingProp : fetched.isFetching;
  const source = itemsProp ?? fetched.data?.items ?? [];
  // The web engine refused US, not the phrase. "nothing found" would be a lie
  // about the product; say what actually happened and that it passes.
  const throttled = usesProp ? !!throttledProp : !!fetched.data?.throttled;
  const rateLimited = `the web image search is not answering us right now (blocked or rate-limited) · it passes, try again later`;
  // What the server actually searched — shown IN the box, not as a placeholder.
  const searched = applied || (usesProp ? (searchedTerm ?? "") : (fetched.data?.query ?? query ?? ""));
  const boxRef = useRef<HTMLInputElement | null>(null);
  useEffect(() => {
    setTerm((t) => nextTerm({ searched, term: t, touched, focused: !!boxRef.current && document.activeElement === boxRef.current }));
  }, [searched, touched]);

  const [broken, setBroken] = useState<Set<string>>(new Set());
  // How much room the header REALLY has. The first column is as wide as the
  // item's own photos, so an item with three of them pushes this group right
  // until its tail falls off the end - which is how "Pick best" disappeared on
  // a card that simply had more photos. Measured, so the box gives way instead
  // of the buttons.
  const portRef = useRef<HTMLDivElement | null>(null);
  const leadRef = useRef<HTMLDivElement | null>(null);
  const [room, setRoom] = useState<number | null>(null);
  useEffect(() => {
    const port = portRef.current;
    if (!port) return;
    const measure = () => {
      const lead = leadRef.current?.getBoundingClientRect().width ?? 0;
      // What the item's own photos still take from this row - not what they take
      // in total. The group is sticky, so once they scroll past it pins to the
      // left edge and that space is genuinely free; measuring only at rest left
      // the box reserving room for photos no longer on screen.
      const stillVisible = Math.max(0, lead - port.scrollLeft);
      // 566px is label + a comfortable box + both buttons + gaps. Past that the
      // box only gets wider than a search phrase needs - and, since the tiles
      // scroll UNDER this group, a wider one would cover the pictures it exists
      // to search for.
      setRoom(Math.min(566, Math.max(200, port.clientWidth - stillVisible - 24)));
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(port);
    if (leadRef.current) ro.observe(leadRef.current);
    port.addEventListener("scroll", measure, { passive: true });
    return () => {
      ro.disconnect();
      port.removeEventListener("scroll", measure);
    };
  }, [compact]);
  const opts = source.filter((o) => !broken.has(o.url));
  const noneLoaded = source.length > 0 && opts.length === 0;
  const failedToLoad = (
    <span className="inline-flex flex-wrap items-center gap-1.5 not-italic">
      {source.length} {source.length === 1 ? "picture" : "pictures"} found, none would load.
      <button
        type="button"
        onClick={() => {
          setBroken(new Set());
          if (usesProp) onSearch?.(searched);
          else void fetched.refetch();
        }}
        className="inline-flex min-h-9 shrink-0 items-center rounded-md border border-line dark:border-slate-600 px-2.5 text-xs font-medium text-content dark:text-mortar-100 hover:border-faint"
      >
        Try again
      </button>
    </span>
  );
  // What the server remembers for a record: the photo in use and the AI's
  // pick, marked after any reload. A caller that knows better (a pick it
  // just made) says so.
  const inUse = currentUrl ?? fetched.data?.in_use_url ?? null;
  const aiUrl = bestUrl ?? fetched.data?.ai_url ?? null;
  const aiReason = bestReason ?? fetched.data?.ai_reason ?? null;
  // Every result is drawn through the workspace's copy (#4580): the copy the
  // person sees is the one a pick stores.
  const shown = (u: string, page?: string) => (activeSlug ? shownPictureUrl(activeSlug, u, page) : u);
  const pickTile = (o: ImageOption) => onPick(o.url, o.thumb || undefined, { sourcePage: o.source, searched: searched || undefined });

  function submit(e: FormEvent) {
    e.preventDefault();
    const t = term.trim();
    // An ADDRESS is not a phrase to search for, it is the picture itself. This
    // box used to run it as a query, so the one case where you already have the
    // exact image you want was the case it could not serve.
    const url = imageUrlFrom(t);
    if (url) {
      onPick(url);
      return;
    }
    setApplied(t);
    setFresh((n) => n + 1);
    if (usesProp) onSearch?.(t); // the caller owns fetching in pre-fetched mode
  }

  // Cmd+V in the picker, through the one paste door (usePasteImage): a picture
  // goes to the caller to upload, an address is applied straight away, so
  // pasting never needs a second keystroke, and ordinary text lands in the box
  // to be searched. A caller that cannot take a file keeps the text.
  const rootRef = useRef<HTMLDivElement | null>(null);
  usePasteImage(() => rootRef.current ?? portRef.current, {
    onFiles: onPasteImage ? ([file]) => file && onPasteImage(file) : undefined,
    onUrl: (url) => {
      setTouched(true);
      setTerm(url);
      onPick(url);
    },
  });

  /** The button says what pressing it will DO. Typing an address and being
   *  offered "Search" is the whole misunderstanding, in one word. */
  const submitLabel = imageUrlFrom(term) ? "Use" : "Search";
  const [searchOpen, setSearchOpen] = useState(false);

  function tileClick(o: ImageOption) {
    if (onPreview) onPreview(o.url);
    else setViewIdx(opts.indexOf(o));
  }

  // ONE set of tiles and ONE viewer, rendered by both layouts. The stacked
  // and strip forms differ in chrome only; duplicating the tile markup is
  // how two surfaces that look alike start behaving differently.
  const tiles = opts.map((o) => {
    const isBest = !!aiUrl && o.url === aiUrl;
    const lacks = o.missing?.length ? `no ${o.missing.join(", ")}` : "";
    const named = lacks ? `${o.title} (${lacks})` : o.title;
    return (
      <SelectableTile
        key={o.url}
        selected={!!inUse && o.url === inUse}
        selectedLabel="In use"
        disabled={busy && !phone}
        onClick={() => (phone ? tileClick(o) : pickTile(o))}
        title={phone ? `View full size: ${named} (${o.source})` : isBest ? `AI's pick: ${named} (${o.source})` : `Use this image: ${named} (${o.source})`}
        aria-label={phone ? `View full size: ${named}` : `Use this image: ${named}`}
        // Its own corner: the full-size button takes a finger's width of the bottom.
        topRight={lacks ? <span className="max-w-[3.5rem] truncate rounded bg-black/70 px-1 text-[10px] leading-4 text-white">{lacks}</span> : null}
        topLeft={isBest ? <AiMark /> : phone ? <PhotoSourceBadge kind="web" /> : null}
        bottomRight={
          !phone && (
            <button
              type="button"
              onClick={() => tileClick(o)}
              title="View full size"
              aria-label={`View full size: ${o.title}`}
              // Always visible, not hover-only: on touch there is no hover,
              // and a control you can't see is a control that doesn't exist.
              // Not disabled by `busy` — looking is safe while a pick saves.
              className="rounded bg-black/60 hover:bg-black/80 text-white shadow-md w-6 h-6 flex items-center justify-center"
            >
              <Maximize2 className="w-3 h-3" strokeWidth={2.5} />
            </button>
          )
        }
      >
        {/* CONTAIN. Every tile here is a candidate you are judging against
            the others, and a square crop of a product shot keeps the middle
            band and discards the top and bottom - so a tall bottle or jar
            reads as a stripe of label and the grid stops distinguishing
            anything. */}
        <EntityPhoto
          src={shown(o.thumb || o.url, o.source)}
          alt={o.title}
          fill
          fit="contain"
          className="bg-transparent"
          onBroken={() => setBroken((s) => new Set(s).add(o.url))}
          onUnavailable={() => setBroken((s) => new Set(s).add(o.url))}
        />
      </SelectableTile>
    );
  });

  const lightbox = viewIdx !== null && opts[viewIdx] && (
        <ImageLightbox
          items={opts.map((o) => ({
            key: o.url,
            url: shown(o.url, o.source),
            thumbUrl: shown(o.thumb || o.url, o.source),
            caption: `${o.title} · ${o.source}`,
            href: o.source,
          }))}
          index={viewIdx}
          onIndex={setViewIdx}
          onClose={() => setViewIdx(null)}
          action={{
            label: "Use this image",
            busy,
            onAction: (it) => {
              const o = opts.find((x) => x.url === it.key);
              if (o) pickTile(o);
              setViewIdx(null);
            },
          }}
          onItemError={(it) => {
            // Full-size dead but the thumb loaded — drop it and close rather than
            // leaving a broken image filling the screen.
            setBroken((s) => new Set(s).add(it.key));
            setViewIdx(null);
          }}
        />
      );

  // ── compact: the strip layout ───────────────────────────────────────
  // Same data, same handlers, same tile markup - only the chrome differs.

  if (compact && phone) {
    // The phone strip. The controls (the web label, Search, Pick best) sit in
    // a toolbar that never scrolls; Search opens a full-width query row of
    // its own; only the thumbnails scroll sideways. On the desktop strip the
    // controls share the tiles' scroll container (sticky), which at 393px
    // squeezed the query field to 41px and let it resize to 145px once the
    // strip was scrolled (#2982). Provenance rides the tiles as badges,
    // since a label outside the scroller cannot line up with tiles that move.
    const hasOwn = !!leading;
    return (
      <div ref={rootRef} className="min-w-0 space-y-1.5">
        <div className="flex flex-wrap items-center gap-[8px]">
          <span className="text-xs font-medium text-content">{hasOwn ? "Your photos and the web" : "Pictures on the web"}</span>
          <span className="flex-1" />
          {searchable && (
            <button
              type="button"
              onClick={() => setSearchOpen((o) => !o)}
              aria-expanded={searchOpen}
              className={"inline-flex min-h-9 shrink-0 items-center rounded-md border px-2.5 text-xs font-medium " + (searchOpen ? "border-accent text-accent" : "border-line dark:border-slate-600 text-muted")}
            >
              Search
            </button>
          )}
          {onPickBest && (
            <button
              type="button"
              onClick={() => onPickBest(opts)}
              disabled={pickingBest || busy}
              title="Let AI pick the cleanest catalog photo: the product alone, correct colour, no people"
              className="inline-flex min-h-9 shrink-0 items-center gap-1 rounded-md border border-cobble-300 dark:border-cobble-700 bg-cobble-50 dark:bg-cobble-900/30 px-2.5 text-xs font-medium text-accent disabled:opacity-50"
            >
              <Sparkles size={12} className={pickingBest ? "animate-pulse" : ""} />
              {pickingBest ? "picking…" : "Pick best"}
            </button>
          )}
        </div>
        {searchable && searchOpen && (
          <form onSubmit={submit} className="flex items-center gap-1.5">
            <SearchInput
              autoFocus
              value={term}
              onChange={(v) => {
                setTouched(true);
                setTerm(v);
              }}
              placeholder="search or paste a link…"
              aria-label="Search for a picture, or paste a link"
              size="lg"
              wrapperClassName="w-full min-w-0"
            />
            <button
              type="submit"
              disabled={busy}
              className="inline-flex min-h-10 shrink-0 items-center rounded-md bg-cobble-600 px-3 text-sm font-medium text-white disabled:opacity-50"
            >
              {submitLabel}
            </button>
            <button
              title="Close search"
              type="button"
              onClick={() => setSearchOpen(false)}
              aria-label="Close search"
              className="inline-flex min-h-10 min-w-10 shrink-0 items-center justify-center rounded-md border border-line dark:border-slate-600 text-faint"
            >
              <X size={16} />
            </button>
          </form>
        )}
        <div ref={portRef} className="min-w-0 overflow-x-auto overflow-y-hidden no-scrollbar pb-1">
          <div className="flex w-max items-center gap-2">
            {hasOwn && (
              <div className="relative flex items-center gap-2">
                <span className="absolute left-1 top-1 z-10 pointer-events-none">
                  <PhotoSourceBadge kind="camera" />
                </span>
                {leading}
              </div>
            )}
            {opts.length > 0 && tiles}
          </div>
        </div>
        {loading ? (
          <div className="text-xs text-faint animate-pulse">finding photo options…</div>
        ) : opts.length === 0 ? (
          <div className={`text-xs italic ${throttled ? "text-amber-700 dark:text-amber-300" : "text-faint"}`}>
            {noneLoaded ? failedToLoad : throttled ? rateLimited : searched ? `nothing found for "${searched}"` : "no web photos yet"}
          </div>
        ) : null}
        {aiReason && (
          <div className="flex items-start gap-1 text-[11px] text-accent">
            <Sparkles size={11} className="mt-0.5 shrink-0" />
            <span className="min-w-0">{aiReason}</span>
          </div>
        )}
        {lightbox}
      </div>
    );
  }
  if (compact) {
    // TWO ROWS THAT SHARE A COLUMN EDGE.
    //
    // The label and search used to be pushed right with ml-auto, so removing a
    // photo moved the tiles left and left the controls stranded out over
    // nothing. A grid ties them together: column one is as wide as the item's
    // own photos (or their label, whichever is wider), so "Web" and its box
    // always start exactly where the first web candidate starts.
    //
    // The grid is INSIDE the one scroll container and sized to its content
    // (w-max), so the whole strip still scrolls as a single unit.
    return (
      <div ref={portRef} className="min-w-0 overflow-x-auto overflow-y-hidden no-scrollbar pb-1">
        <div className="grid grid-cols-[auto_auto] gap-x-3 gap-y-1 w-max">
          {/* A FLOOR, so the web half starts at the same x on every card. This
              column is content-sized, so an item with photos pushed it wider
              than one without and the two strips did not line up. */}
          <div ref={leadRef} className="flex min-w-[6.5rem] items-center gap-2">{leadingLabel}</div>
          {/* STICKY. The header shares the tiles' scroll container so it can
              line up with the first web candidate, but scrolling the strip used
              to carry the search box off to the left with it. "Your photos" is
              free to scroll away - it labels tiles that have gone - while the
              web controls stay put, because you reach for them precisely when
              you are scrolling the candidates. The background is the panel's
              own, so the label passing underneath is masked. */}
          <div className="min-w-0">
            {/* The PINNED thing has to be content-width. Sticky can only shift
                an element inside its own containing block, and this cell fills
                the whole web column (1048px in a 712px port), so a sticky cell
                had no room to move and simply scrolled away. */}
            {/* The mask is the panel's COMPOSITE colour, measured rather than guessed:
                the panel paints a 40% tint over the card, so no single utility
                matches it and layering two guesses left a pale blob beside the
                last control. card + tint, resolved:
                  light  #fff        + rgba(251,249,244,.4) -> rgb(253,253,251)
                  dark   rgb(51,65,85) + rgba(15,23,42,.4)  -> rgb(37,48,68) */}
            <div
              // A definite width, not just a cap: w-max would size to content and
              // leave the box nothing to flex into, so it sat at its minimum on
              // every card no matter how much room there was.
              style={room ? { width: room } : undefined}
              className="sticky left-0 z-10 flex max-w-full items-center gap-2 pr-2 bg-[rgb(253,253,251)] dark:bg-[rgb(37,48,68)]"
            >
            <span className="text-xs font-medium text-content shrink-0">Web</span>
            {searchable && phone && !searchOpen && (
              <button
                type="button"
                onClick={() => setSearchOpen(true)}
                className="shrink-0 rounded border border-line dark:border-slate-600 px-2 py-0.5 text-[11px] font-medium text-muted hover:text-content"
              >
                Search
              </button>
            )}
            {searchable && (!phone || searchOpen) && (
              <form onSubmit={submit} className="flex min-w-0 flex-1 items-center gap-1">
                <SearchInput
                  value={term}
                  onChange={(v) => {
                    setTouched(true);
                    setTerm(v);
                  }}
                  placeholder="search or paste a link…"
                  aria-label="Search for a picture, or paste a link"
                  size="sm"
                  wrapperClassName="w-full min-w-0"
                />
                <button
                  type="submit"
                  disabled={busy}
                  className="shrink-0 rounded border border-line dark:border-slate-600 px-2 py-0.5 text-[11px] font-medium text-muted hover:text-content hover:border-faint disabled:opacity-50"
                >
                  {submitLabel}
                </button>
              </form>
            )}
            {onPickBest && (
              <button
                type="button"
                onClick={() => onPickBest(opts)}
                disabled={pickingBest || busy}
                title="Let AI pick the cleanest catalog photo: the product alone, correct colour, no people"
                className="shrink-0 inline-flex items-center gap-1 rounded-full border border-cobble-300 dark:border-cobble-700 bg-cobble-50 dark:bg-cobble-900/30 px-2 py-0.5 text-[11px] font-medium text-accent hover:border-accent transition disabled:opacity-50"
              >
                <Sparkles size={11} className={pickingBest ? "animate-pulse" : ""} />
                {pickingBest ? "picking…" : "Pick best"}
              </button>
            )}
            </div>
          </div>

          <div className="flex items-center gap-2">{leading}</div>
          <div className="flex items-center gap-2">
            {loading ? (
              <div className="text-xs text-faint animate-pulse px-2">finding photo options…</div>
            ) : opts.length === 0 ? (
              <div className={`text-xs italic px-2 ${throttled ? "text-amber-700 dark:text-amber-300" : "text-faint"}`}>
                {noneLoaded ? failedToLoad : throttled ? rateLimited : searched ? `nothing found for "${searched}"` : "no web photos yet"}
              </div>
            ) : (
              tiles
            )}
          </div>
        </div>
        {aiReason && (
          <div className="mt-1 flex items-start gap-1 text-[11px] text-accent">
            <Sparkles size={11} className="mt-0.5 shrink-0" />
            <span className="min-w-0">{aiReason}</span>
          </div>
        )}
        {lightbox}
      </div>
    );
  }

  // The record page's panel (#4515): one row of controls (the search, Search,
  // AI Pick), one short line on what a tap does, the tiles, then where they
  // came from in small type. The help used to be two lines beside AI Pick
  // and wrapped awkwardly on a phone.
  const aiPick = onPickBest && (
    <button
      type="button"
      onClick={() => onPickBest(opts)}
      disabled={pickingBest || busy || opts.length === 0}
      title="Let AI pick the cleanest catalog photo and use it: the product alone, correct colour, no people"
      className="inline-flex min-h-9 shrink-0 items-center gap-1 rounded-md border border-cobble-300 dark:border-cobble-700 bg-cobble-50 dark:bg-cobble-900/30 px-2.5 text-xs font-medium text-accent hover:border-accent transition disabled:opacity-50"
    >
      <Sparkles size={12} className={pickingBest ? "animate-pulse" : ""} />
      {pickingBest ? "Picking…" : "AI Pick"}
    </button>
  );
  return (
    <div ref={rootRef} className="space-y-1.5">
      {searchable ? (
        <form onSubmit={submit} className="flex flex-wrap items-center justify-end gap-1.5">
          <SearchInput
            ref={boxRef}
            value={term}
            onChange={(v) => {
              setTouched(true);
              setTerm(v);
            }}
            // Left untyped, it shows what was searched again.
            onBlur={() => setTerm((t) => nextTerm({ searched, term: t, touched }))}
            placeholder="search or paste an image link…"
            aria-label="Search for a picture, or paste an image link"
            size="sm"
            // In a narrow column the box takes its own line and the buttons
            // go under it: beside them it showed three letters (#10058).
            wrapperClassName="flex-1 basis-56 min-w-0"
          />
          <button
            type="submit"
            disabled={busy}
            className="inline-flex min-h-9 shrink-0 items-center rounded-md border border-line dark:border-slate-600 px-3 text-xs font-medium text-content dark:text-mortar-100 hover:border-faint disabled:opacity-50"
          >
            {submitLabel}
          </button>
          {aiPick}
        </form>
      ) : (
        aiPick && <div className="flex justify-end">{aiPick}</div>
      )}
      {touched && searchable && (
        <button
          type="button"
          onClick={() => {
            setTouched(false);
            setApplied("");
          }}
          className="text-[11px] text-faint hover:text-content"
          title="Back to the derived search"
        >
          reset the search
        </button>
      )}
      {loading ? (
        <div className="text-[11px] text-faint animate-pulse">finding photo options…</div>
      ) : opts.length === 0 ? (
        <div className={`text-[11px] italic ${throttled ? "text-amber-700 dark:text-amber-300" : "text-faint"}`}>
          {noneLoaded ? failedToLoad : throttled ? rateLimited : searched ? `no images found for "${searched}"` : "no photo options"}
        </div>
      ) : (
        <div className="space-y-1.5">
          <div className="text-xs text-content dark:text-mortar-100">{label ?? "Tap to use · ⤢ full size"}</div>
          {/* Wrapping, not a sideways strip: at phone width a strip ran off
              the edge with nothing to say there was more of it. */}
          <div data-testid="image-options-grid" className="flex flex-wrap gap-1.5">
            {tiles}
          </div>
          {aiReason && (
            <div data-testid="ai-pick-reason" className="flex items-start gap-1 text-[11px] text-accent">
              <Sparkles size={11} className="mt-0.5 shrink-0" />
              <span className="min-w-0">{aiReason}</span>
            </div>
          )}
          <div className="text-[10px] text-faint">
            {throttled ? "From the photo library only: the web search is not answering right now." : "From DuckDuckGo and Wikimedia Commons."}
          </div>
        </div>
      )}

      {/* Full-screen viewer — the shared app-wide ImageLightbox. Candidates are
          the filmstrip; "Use this image" is the primary action. */}
      {lightbox}
    </div>
  );
}
