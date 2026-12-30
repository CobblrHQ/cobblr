import { nameColour } from "@cobblr/platform-contract/colour";
// Loaded filament: the spools on this printer, one per slot. Contributed by
// digifab onto a machine's page through the panel seam.
//
// A printer is a place: a loaded spool is IN it (placement), in a numbered
// slot. Loading a spool into a full slot sends the one there back to its own
// shelf. A finished print takes each filament's grams off the spool in its
// slot, so the job needs no spool picked.
//
// One control loads: Load a spool on a slot opens a search of your things
// with the camera's Scan beside it (for a phone). A scanner gun works too:
// while this page is open, a scanned spool label loads it instead of opening
// its page. A single-slot printer with nothing loaded is one line (#6337).

import { quantityNumber } from "@cobblr/platform-contract/quantity-number";
import { useState } from "react";
import { Link } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Modal, NumberInput, readNumber, SearchInput, useFieldDraft, useToast, useRunAction, WorkspaceLink } from "@cobblr/platform-web";
import { api, type DigifabLoaded, type PlatformEntityKind, type PlatformResolvedEntity } from "../../lib/api";
import { resolveScannedThing, useScanTarget, type ScannedThing } from "../../lib/scanTarget";
import { Swatch } from "../../components/SpoolSwatches";
import { ScanOneSheet } from "../../components/ScanOneSheet";
import type { EntityDetailPanelCtx } from "../../panels/types";
import { errorSentence } from "@cobblr/platform-web";

const SLOT_CHOICES = [1, 2, 3, 4, 5, 6, 8, 12, 16];

// What loads on a printer: stock kept in any Inventory list (Parts, Spools),
// never a catalog of filament types or vendors. The picker searched only Parts,
// so a spool in Spools was never found (#8646); the picker and a scanned label
// read this one rule.
export function spoolKinds(kinds: readonly PlatformEntityKind[] | undefined): PlatformEntityKind[] {
  return (kinds ?? []).filter((k) => k.module_name === "inventory" && k.profile === "stock-material");
}

function amount(t: PlatformResolvedEntity): string | null {
  const q = Number(t.fields?.qty);
  if (!Number.isFinite(q)) return null;
  const unit = typeof t.fields?.unit === "string" && t.fields.unit !== "each" ? ` ${t.fields.unit}` : "";
  return `${quantityNumber(q)}${unit} left`;
}

export function LoadedSpoolsPanel({ ctx }: { ctx: EntityDetailPanelCtx }) {
  const { slug, entityId: machineId } = ctx;
  const qc = useQueryClient();
  const toast = useToast();
  // PRESS-ARGS: The loaded record supplies the QR label target.
  const runAction = useRunAction();
  const key = ["digifab-loaded", slug, machineId];
  const stationPath = `/station/printer/${machineId}`;
  const q = useQuery({ queryKey: key, queryFn: () => api.digifabLoaded(slug, machineId) });
  const kinds = useQuery({ queryKey: ["entity-kinds", slug], queryFn: () => api.listEntityKinds(slug), staleTime: 300_000 });
  const [picking, setPicking] = useState<string | null>(null);
  const [scanning, setScanning] = useState<string | null>(null);

  const set = (next: DigifabLoaded) => qc.setQueryData(key, next);
  const save = async (patch: { load_purge_g?: number; prime_line_g?: number }) => {
    try {
      set(await api.digifabSetSlots(slug, machineId, patch));
    } catch (err) {
      toast.error(errorSentence(err));
    }
  };
  const stock = spoolKinds(kinds.data?.items);
  const isThing = (kind: string) => stock.some((k) => k.id === kind);

  const load = async (thing: ScannedThing, slot?: string): Promise<string> => {
    const out = await api.digifabLoad(slug, machineId, thing.id, slot);
    set(out);
    const name = out.loaded.find((l) => l.slot === out.slot)?.thing.title ?? (thing.label || "it");
    const back = out.returned[0];
    return back
      ? `Loaded ${name} in slot ${out.slot}. ${back.thing.title ?? "The one it replaced"} went back${back.to?.title ? ` to ${back.to.title}` : ""}.`
      : `Loaded ${name} in slot ${out.slot}.`;
  };

  // A scanner gun: a spool's label scanned while this page is open loads it.
  useScanTarget(q.data ? { takes: isThing, take: (t) => load(t) } : null);

  const unload = async (slot: string) => {
    try {
      const out = await api.digifabUnload(slug, machineId, slot);
      set(out);
      toast.success(out.to?.title ? `Back to ${out.to.title}.` : "Taken off the printer.");
    } catch (e) {
      toast.error(errorSentence(e));
    }
  };

  const scanned = async (code: string, slot: string) => {
    setScanning(null);
    const thing = await resolveScannedThing(slug, code);
    if (!thing || !isThing(thing.kind)) {
      toast.error("That code isn't a spool here.");
      return;
    }
    try {
      toast.success(await load(thing, slot || undefined));
    } catch (e) {
      toast.error(errorSentence(e));
    }
  };

  if (!q.data) return null;
  const { slots, loaded, purge } = q.data;
  const says = new Map((q.data.printer_says ?? []).map((r) => [r.slot, r]));
  const bySlot = new Map(loaded.map((l) => [l.slot, l.thing]));
  const firstEmpty = Array.from({ length: slots }, (_, i) => String(i + 1)).find((s) => !bySlot.has(s)) ?? "1";

  const sheets = (
    <>
      <PickThing
        open={picking != null}
        slug={slug}
        slot={picking ?? "1"}
        kinds={stock}
        onClose={() => setPicking(null)}
        onPick={async (t) => {
          const slot = picking ?? undefined;
          setPicking(null);
          try {
            toast.success(await load({ kind: t.kind, id: t.id, label: t.title }, slot));
          } catch (e) {
            toast.error(errorSentence(e));
          }
        }}
        onScan={() => {
          setScanning(picking ?? firstEmpty);
          setPicking(null);
        }}
      />
      <ScanOneSheet
        open={scanning != null}
        title={`Scan a spool for slot ${scanning ?? firstEmpty}`}
        hint="Point the camera at the spool's label."
        onCode={(code) => void scanned(code, scanning ?? "")}
        onClose={() => setScanning(null)}
      />
    </>
  );

  if (slots === 1 && loaded.length === 0) {
    return (
      <section className="flex flex-wrap items-center gap-x-2 rounded-lg border border-line dark:border-slate-700 px-3 py-1 text-sm" data-testid="loaded-spools">
        <span className="font-semibold text-content dark:text-mortar-100">Loaded filament</span>
        <span className="text-muted dark:text-slate-400">none</span>
        <button type="button" className="ml-auto min-h-11 px-2 text-accent" onClick={() => setPicking("1")}>
          Load a spool
        </button>
        {sheets}
      </section>
    );
  }

  return (
    <section className="rounded-lg border border-line dark:border-slate-700" data-testid="loaded-spools">
      <header className="flex flex-wrap items-center gap-2 px-3 py-2 border-b border-line dark:border-slate-700">
        <h3 className="flex-1 text-sm font-semibold text-content dark:text-mortar-100">Loaded filament</h3>
        <label className="text-xs text-muted dark:text-slate-400">
          Slots{" "}
          <select
            className="input min-h-11 py-0 w-16"
            value={slots}
            aria-label="Filament slots"
            onChange={async (e) => {
              try {
                set(await api.digifabSetSlots(slug, machineId, Number(e.target.value)));
              } catch (err) {
                toast.error(errorSentence(err));
              }
            }}
          >
            {[...new Set([...SLOT_CHOICES, slots])].sort((a, b) => a - b).map((n) => (
              <option key={n} value={n}>
                {n}
              </option>
            ))}
          </select>
        </label>
        {purge && (
          <>
            <GramsField label="Purge on load (g)" testId="loaded-load_purge_g" value={purge.purge_g} onSave={(n) => save({ load_purge_g: n })} />
            <GramsField label="Prime line (g)" testId="loaded-prime_line_g" value={purge.prime_g} onSave={(n) => save({ prime_line_g: n })} />
          </>
        )}
      </header>
      <ul className="divide-y divide-line dark:divide-slate-700">
        {Array.from({ length: slots }, (_, i) => String(i + 1)).map((slot) => {
          const t = bySlot.get(slot);
          return (
            <li key={slot} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2 text-sm" data-testid="loaded-slot">
              <span className="w-14 shrink-0 font-mono text-xs text-muted dark:text-slate-400">{slots > 1 ? `Slot ${slot}` : "Loaded"}</span>
              {t ? (
                <>
                  {t.detailUrl ? (
                    <Link to={t.detailUrl} className="flex-1 min-w-0 basis-40 truncate text-content dark:text-mortar-100 hover:text-accent">
                      {t.title}
                    </Link>
                  ) : (
                    <span className="flex-1 min-w-0 basis-40 truncate">{t.title}</span>
                  )}
                  <span className="inline-flex items-center gap-1.5"><Swatch color={typeof t.fields?.color === "string" ? t.fields.color : null} size={14} /><span>{nameColour(t.fields?.color)}</span></span>
                  {amount(t) && <span className="font-mono text-xs text-muted dark:text-slate-400">{amount(t)}</span>}
                  <button type="button" className="min-h-11 text-sm text-accent px-2" onClick={() => runAction({ actionId: "labels:print", entityKind: t.kind, entityId: t.id })}>Queue QR label</button>
                  <button type="button" className="min-h-11 text-sm text-accent px-2" onClick={() => setPicking(slot)}>
                    Swap
                  </button>
                  <button type="button" className="min-h-11 text-sm text-muted px-2 hover:text-content" onClick={() => void unload(slot)}>
                    Take off
                  </button>
                </>
              ) : (
                <>
                  <span className="flex-1 text-faint dark:text-slate-500 italic">Nothing loaded</span>
                  <button type="button" className="min-h-11 text-sm text-accent px-2" onClick={() => setPicking(slot)}>
                    Load a spool
                  </button>
                </>
              )}
              {says.get(slot) && (
                <span className="flex basis-full flex-wrap items-center gap-x-2 pl-[4.25rem] text-[11px] text-muted dark:text-slate-400" data-testid="loaded-printer-says">
                  {says.get(slot)!.type ? (
                    <>
                      <Swatch color={says.get(slot)!.color} size={14} />
                      <span>{`The printer says: ${[says.get(slot)!.color_name, says.get(slot)!.type].filter(Boolean).join(" ")}`}</span>
                      {says.get(slot)!.color && <span className="text-[10px] opacity-70">{says.get(slot)!.color}</span>}
                    </>
                  ) : says.get(slot)!.present ? "The printer has something here but has not been told what it is" : "The printer says: empty"}
                  {!t && (says.get(slot)!.type || says.get(slot)!.present) ? (
                    <WorkspaceLink className="inline-flex min-h-11 items-center rounded border border-accent px-3 font-semibold text-accent" slug={slug} to={`${stationPath}/slot/${slot}`} data-testid="loaded-which-spool">Which spool is this?</WorkspaceLink>
                  ) : says.get(slot)!.type ? (
                    <WorkspaceLink className="text-accent" slug={slug} to={`${stationPath}/slot/${slot}`}>Say which spool</WorkspaceLink>
                  ) : null}
                </span>
              )}
            </li>
          );
        })}
      </ul>
      <p className="px-3 py-2 text-[11px] text-muted dark:text-slate-400 border-t border-line dark:border-slate-700">
        A finished print, started anywhere, takes each filament's grams off the spool in its slot; a printer that reports its trays keeps this list to match. With a scanner, scan a spool's label while this page is open to load it.
        {ctx.hints?.station !== "printer" && (
          <>
            {" "}
            <WorkspaceLink className="text-accent" slug={slug} to={stationPath}>Open printer station</WorkspaceLink>
          </>
        )}
      </p>
      {sheets}
    </section>
  );
}

/** A printer's grams of purge or prime line: written when the box is left, never as 0 for an emptied box. */
function GramsField({ label, testId, value, onSave }: { label: string; testId: string; value: number; onSave: (n: number) => void }) {
  const field = useFieldDraft(String(value));
  return (
    <label className="text-xs text-muted dark:text-slate-400">
      {label}{" "}
      <NumberInput
        className="input min-h-11 py-0 w-16"
        inputMode="decimal"
        min={0}
        max={50}
        step={0.1}
        aria-label={label}
        data-testid={testId}
        value={field.draft}
        onChange={(e) => field.setDraft(e.target.value)}
        onBlur={() => {
          const n = readNumber(field.draft);
          if (n === null || n < 0 || n === value || !field.mayWrite()) return field.reset();
          field.committed(String(n));
          onSave(n);
        }}
      />
    </label>
  );
}

function PickThing({ open, slug, slot, kinds, onClose, onPick, onScan }: { open: boolean; slug: string; slot: string; kinds: PlatformEntityKind[]; onClose: () => void; onPick: (t: PlatformResolvedEntity) => void; onScan: () => void }) {
  const [text, setText] = useState("");
  const found = useQuery({
    queryKey: ["loaded-pick", slug, kinds.map((k) => k.id), text],
    queryFn: async () => ({ items: (await Promise.all(kinds.map((k) => api.listEntities(slug, k.id, text.trim() || undefined)))).flatMap((r) => r.items) }),
    enabled: open && kinds.length > 0,
    staleTime: 10_000,
  });
  // Where a spool is added: the Spools list when there is one, else Parts.
  const home = kinds.find((k) => k.instance_name) ?? kinds[0];
  const homePath = home?.detail_route?.replace(/\/\{id\}$/, "") ?? "/inventory";
  const none = kinds.length === 0 || (found.data?.items.length === 0 && !text.trim());
  return (
    <Modal open={open} onClose={onClose} title={`Load slot ${slot}`} size="sm">
      <div className="space-y-2" data-testid="loaded-pick">
        <div className="flex gap-2">
          <SearchInput wrapperClassName="flex-1" autoFocus placeholder="Search your spools" aria-label="Search your spools" value={text} onChange={setText} />
          <button type="button" className="px-3 rounded-md border border-line dark:border-slate-700 text-sm" onClick={onScan}>
            Scan
          </button>
        </div>
        <ul className="max-h-72 overflow-y-auto divide-y divide-line dark:divide-slate-700">
          {(found.data?.items ?? []).slice(0, 50).map((t) => (
            <li key={t.id}>
              <button type="button" className="w-full text-left px-2 py-2 text-sm hover:bg-subtle dark:hover:bg-slate-800" onClick={() => onPick(t)}>
                <span className="block truncate">{t.title}</span>
                {(amount(t) || t.subtitle) && <span className="block text-xs text-muted dark:text-slate-400 truncate">{[amount(t), t.subtitle].filter(Boolean).join(" · ")}</span>}
              </button>
            </li>
          ))}
          {none ? (
            <li className="px-2 py-3 text-sm text-muted">
              No spools here yet.{" "}
              <WorkspaceLink className="text-accent" slug={slug} to={homePath}>Add a spool</WorkspaceLink>
            </li>
          ) : found.data && found.data.items.length === 0 && <li className="px-2 py-3 text-sm text-muted">Nothing matches.</li>}
        </ul>
      </div>
    </Modal>
  );
}
