// The banner of a sensitivity label, on every screen that shows a labelled
// record and on every page of paper printed from one.
//
// The panel host draws it (panels.tsx), not a panel: a workspace may hide a
// panel, and a person may hide a face, and neither may take this off.
import { useEffect, useId, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { useQuery } from "@tanstack/react-query";
import { FloatingChrome } from "./FloatingChrome";
import { usePlatformWeb } from "./context";

export interface BannerLabel {
  id: string;
  banner: string;
  color: string;
}

// Two labelled records can be on one page (a drawing opened over its job).
// They share one bar, which says what either says.
const showing = new Map<string, readonly BannerLabel[]>();
const heard = new Set<() => void>();
let all: { first: string | null; labels: readonly BannerLabel[] } = { first: null, labels: [] };
function changed() {
  const byId = new Map([...showing.values()].flat().map((l) => [l.id, l]));
  all = { first: showing.keys().next().value ?? null, labels: [...byId.values()] };
  heard.forEach((h) => h());
}
const subscribe = (h: () => void) => {
  heard.add(h);
  return () => void heard.delete(h);
};
const read = () => all;

/** Black or white, whichever can be read on this colour. */
export function inkOn(hex: string): "#000000" | "#ffffff" {
  const channel = (at: number) => {
    const c = parseInt(hex.slice(at, at + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  const light = 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5);
  return light > 0.179 ? "#000000" : "#ffffff";
}

/** The bar for these labels, for as long as this is on the page. */
export function LabelBanner({ labels }: { labels: readonly BannerLabel[] }) {
  const key = useId();
  const { first, labels: said } = useSyncExternalStore(subscribe, read, read);
  const same = JSON.stringify(labels);
  useEffect(() => {
    if (!labels.length) return;
    showing.set(key, labels);
    changed();
    return () => {
      showing.delete(key);
      changed();
    };
    // `same` is the labels by value, so a refetch does not flash the bar.
  }, [key, same]);
  if (first !== key || !said.length) return null;
  const words = said.map((l) => l.banner).join("  |  ");
  const color = said[0]!.color;
  const style = { background: color, color: inkOn(color) };
  const bar = "px-3 py-0.5 text-center text-xs font-bold tracking-wide";
  return (
    <>
      <FloatingChrome anchor="top" reserveTop yields={false} role="note" aria-label={`Sensitivity label: ${words}`} data-testid="record-banner" className={`z-[1500] ${bar} print:hidden`} style={style}>
        {words}
      </FloatingChrome>
      {/* A fixed element repeats on every printed page. Black on white: ink
          and a fax keep the words where a colour would not. */}
      {createPortal(
        <div aria-hidden className="hidden print:block" data-testid="record-banner-print">
          {(["fc-top", "fc-bottom"] as const).map((edge) => (
            <div key={edge} className={`fc-fixed ${edge} z-[3000] bg-white dark:bg-white text-black dark:text-black ${bar}`}>
              {words}
            </div>
          ))}
        </div>,
        document.body,
      )}
    </>
  );
}

const CANNOT_SAY: BannerLabel = { id: "unread", banner: "This record's sensitivity label could not be read. Treat it as controlled.", color: "#b91c1c" };

/** The labels on one record. A workspace with none asks once and then never. */
export function RecordBanner({ kind, id }: { kind: string; id: string }) {
  const { api, orgSlug } = usePlatformWeb();
  const used = useQuery({
    queryKey: ["record-labels-used", orgSlug],
    queryFn: () => api.recordLabelsUsed!(orgSlug),
    enabled: !!api.recordLabelsUsed,
    staleTime: 5 * 60_000,
  });
  const on = !!used.data && !!id && kind.includes(":");
  const labels = useQuery({
    queryKey: ["record-access", orgSlug, id, "labels"],
    queryFn: () => api.recordLabels!(orgSlug, kind, id),
    enabled: on && !!api.recordLabels,
    staleTime: 30_000,
  });
  const shown = labels.isError ? [CANNOT_SAY] : (labels.data ?? []);
  const labelled = !!labels.data?.length;
  useEffect(() => {
    if (!labelled) return;
    // Only the browser knows a page was printed.
    const printed = () => void api.recordPrinted?.(orgSlug, kind, id).catch(() => undefined);
    window.addEventListener("beforeprint", printed);
    return () => window.removeEventListener("beforeprint", printed);
  }, [labelled, api, orgSlug, kind, id]);
  return <LabelBanner labels={on ? shown : []} />;
}
