// Spools as a scrolling grid of swatches: a big round of the spool's own colour, then its material and
// name, grams left and the number to write on it. One tap picks. The one picker for "which spool is it?",
// so the printer's page and a print's dialog can use it later (#10018). Three across at 390 px, every
// target at least 44 px, nothing that scrolls sideways.
import { NAMED_COLOURS, nameColour, parseColour } from "@cobblr/platform-contract/colour";
import { Swatch as ColourSwatch, useImageSrc } from "@cobblr/platform-web";
import type { SlotSpool } from "../lib/api";

const HEX = /^#[0-9a-f]{6}$/i;

/** The common filament colours, for saying a colour without typing: a spool that is new. */
export const COMMON_COLORS: Array<{ name: string; hex: string }> = NAMED_COLOURS.filter((c) => c.common).map((c) => ({ name: c.name, hex: c.hex }));

export const MATERIALS = ["PLA", "PETG", "ABS", "ASA", "TPU", "PA", "PC"];

export function colorDistance(a: string | null | undefined, b: string | null | undefined): number {
  if (!a || !b || !HEX.test(a) || !HEX.test(b)) return Infinity;
  const n = (c: string) => parseInt(c.slice(1), 16);
  const [x, y] = [n(a), n(b)];
  return Math.hypot((x >> 16) - (y >> 16), ((x >> 8) & 255) - ((y >> 8) & 255), (x & 255) - (y & 255));
}

const when = (iso: string | null) => (iso ? new Date(iso).toLocaleDateString(undefined, { month: "short", day: "numeric" }) : null);

/** What tells identical spools apart: their number, what is left, when opened, where each is. */
export function spoolFacts(s: SlotSpool): string {
  return [
    nameColour(s.color),
    s.material,
    s.asset_id != null ? `#${s.asset_id}` : null,
    s.grams_left != null ? `${Math.round(s.grams_left)} g left` : null,
    s.state === "sealed" ? "sealed" : when(s.opened) ? `opened ${when(s.opened)}` : null,
    s.where ? `in ${s.where}` : null,
  ].filter(Boolean).join(" · ");
}

/** The spool's own colour as a round; with its photo, the photo in the round and a small colour dot beside it, so a list of white boxes can still be told apart. */
export function Swatch({ color, image, size = 64 }: { color: string | null; image?: string | null; size?: number }) {
  const ok = !!parseColour(color);
  const src = useImageSrc(image ?? null);
  return (
    <span aria-hidden className="relative inline-block shrink-0" style={{ width: size, height: size }}>
      {/* a ring in the text colour, so white on white and black on black still read as a round */}
      <span className="absolute inset-0 rounded-full border-2 border-content/40 overflow-hidden" style={ok ? undefined : { background: "repeating-linear-gradient(45deg,#ccc,#ccc 6px,#eee 6px,#eee 12px)" }}>
        {!src && <ColourSwatch value={color} className="h-full w-full rounded-full" />}
        {/* photo-frame: a fixed-size round swatch, its box is sized before the picture arrives */}
        {src && <img src={src} alt="" className="h-full w-full object-cover" loading="lazy" />}
      </span>
      {src && ok && <span className="absolute -bottom-0.5 -right-0.5" style={{ width: size / 3, height: size / 3 }}><ColourSwatch value={color} className="h-full w-full rounded-full" /></span>}
    </span>
  );
}

export function spoolLine(s: SlotSpool): string {
  return [nameColour(s.color), s.material, s.grams_left != null ? `${Math.round(s.grams_left)} g` : s.state === "sealed" ? "sealed" : null].filter(Boolean).join(" · ");
}

export function SpoolSwatchGrid({ spools, onPick, printerName }: { spools: readonly SlotSpool[]; onPick: (s: SlotSpool) => void; printerName?: (machineId: string) => string | null }) {
  return (
    <ul className="grid grid-cols-3 gap-2" data-testid="spool-swatches">
      {spools.map((s) => (
        <li key={s.id} className="min-w-0">
          <button type="button" className="flex h-full min-h-[9rem] w-full min-w-0 flex-col items-center gap-1 rounded-lg border border-line px-1 py-2 text-center" onClick={() => onPick(s)} data-testid="spool-swatch">
            <Swatch color={s.color} image={s.image_path} />
            <span className="line-clamp-3 w-full break-words text-sm font-semibold leading-tight" title={s.name}>{s.name}</span>
            <span className="w-full truncate text-xs text-muted">{spoolLine(s)}</span>
            <span className="w-full truncate text-xs text-muted">{s.asset_id != null ? `#${s.asset_id}` : ""}</span>
            {s.on_machine && <span className="w-full truncate text-xs text-muted">On {printerName?.(s.on_machine) ?? "a printer"}</span>}
          </button>
        </li>
      ))}
    </ul>
  );
}
