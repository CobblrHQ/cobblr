// "What's on Bambi, slot 1?": the page a "Which spool is on <printer> slot <n>?" card opens,
// from the app, a push or Discord. Made for a phone, at a printer. It already knows the printer
// and the slot. Three ways to answer: scan the barcode (or a label), type what is written
// on the spool (its number, a barcode or a few words), or pick one of the likely spools. One
// match: show it and ask how much is left. Several spools of one barcode: ask which, with what
// tells them apart. None: add it, then load it, here. (#10018)
import { nameColour } from "@cobblr/platform-contract/colour";
import { useState } from "react";
import { useParams } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { errorSentence, FloatingChrome, NumberInput, productName, QueryError, readNumber, SearchInput, usePhotoPick, useRunAction, useToast, usePageTitle, WorkspaceLink } from "@cobblr/platform-web";
import { useActiveOrg } from "../auth/ActiveOrgContext";
import { api, type SlotSpool } from "../lib/api";
import { foldForSearch } from "@cobblr/platform-contract/search-text";
import { resolveScannedThing } from "../lib/scanTarget";
import { ScanOneSheet } from "../components/ScanOneSheet";
import { MAIN_ID, SkipToContent } from "../components/a11y/shell-landmarks";
import { colorDistance, COMMON_COLORS, MATERIALS, Swatch, SpoolSwatchGrid } from "../components/SpoolSwatches";

const AMOUNTS: Array<{ id: string; label: string }> = [
  { id: "full", label: "Full" },
  { id: "three_quarters", label: "Three quarters" },
  { id: "half", label: "Half" },
  { id: "a_quarter", label: "A quarter" },
];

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

/** One slot's question. "Next" goes to another slot on this same page, which starts afresh. */
export function PrinterSlotQuestionPage() {
  const { machineId = "", slot = "1" } = useParams();
  return <SlotQuestionForm key={`${machineId}/${slot}`} machineId={machineId} slot={slot} />;
}

function SlotQuestionForm({ machineId, slot }: { machineId: string; slot: string }) {
  const { activeSlug: slug } = useActiveOrg();
  const qc = useQueryClient();
  const toast = useToast();
  // PRESS-ARGS: the one press (loading a spool) carries the printer, the spool, the slot and any amount the person chose.
  const run = useRunAction();
  const q = useQuery({ queryKey: ["slot-question", slug, machineId, slot], queryFn: () => api.digifabSlotQuestion(slug, machineId, slot) });
  usePageTitle(q.data?.heading ?? "Which spool?");
  const [scanning, setScanning] = useState(false);
  const [text, setText] = useState("");
  const [chip, setChip] = useState<string | null | undefined>(undefined);
  const [options, setOptions] = useState<SlotSpool[] | null>(null);
  const [picked, setPicked] = useState<SlotSpool | null>(null);
  const [left, setLeft] = useState("");
  const [grams, setGrams] = useState("");
  const [fresh, setFresh] = useState<{ step: "material" | "color" | "match" | "amount"; material: string; color: string; colorName: string; barcode: string; image: string | null } | null>(null);
  const [done, setDone] = useState<{ said: string; write: number | null; set: string | null } | null>(null);
  const [busy, setBusy] = useState(false);
  const [labelAsk, setLabelAsk] = useState(false);
  const fail = (e: unknown) => toast.error(errorSentence(e));

  const data = q.data;
  const next = data?.waiting?.[0];
  const materials = [...new Set((data?.candidates ?? []).map((s) => s.material).filter((m): m is string => !!m))];
  const shownChip = chip === undefined ? (data?.printer_says?.type && materials.includes(data.printer_says.type) ? data.printer_says.type : null) : chip;
  const needle = foldForSearch(text.trim());
  const grid = (data?.candidates ?? []).filter((s) => (!shownChip || s.material === shownChip) && (!needle || foldForSearch(`${s.name} ${s.material ?? ""} ${s.asset_id ?? ""}`).includes(needle)));

  const quickColors = (
    <section className="space-y-2" data-testid="slot-quick-colors">
      <p className="font-semibold">Not here? Add it: pick its colour</p>
      <ul className="grid grid-cols-4 gap-2">
        {COMMON_COLORS.map((c) => (
          <li key={c.hex}>
            <button type="button" className="flex min-h-16 w-full flex-col items-center gap-1 rounded border border-line py-1" aria-label={`Add a new ${c.name} spool`} onClick={() => { const material = shownChip ?? data?.printer_says?.type ?? ""; setFresh({ step: material ? "amount" : "material", material, color: c.hex, colorName: c.name, barcode: "", image: null }); }}>
              <Swatch color={c.hex} size={32} />
              <span className="text-xs">{c.name}</span>
            </button>
          </li>
        ))}
      </ul>
    </section>
  );

  const find = async (said: string) => {
    if (!said.trim()) return;
    try {
      const out = await api.digifabFindSpool(slug, machineId, slot, said.trim());
      if (out.matches.length === 1) { setPicked(out.matches[0]!); setOptions(null); return; }
      if (out.matches.length > 1) { setOptions(out.matches); return; }
      setOptions([]);
      setFresh({ step: "material", material: data?.printer_says?.type ?? "", color: data?.printer_says?.color ?? "", colorName: "", barcode: out.by === "barcode" ? said.trim() : "", image: null });
    } catch (e) { fail(e); }
  };
  const scanned = async (code: string) => {
    setScanning(false);
    const thing = await resolveScannedThing(slug, code);
    await find(thing?.id ?? code);
  };
  // No barcode in the photo: keep it, and let the workspace's AI (if it has one) read the label. The reading is a start, never a decision.
  const readLabel = async (file: File) => {
    // photo-not-kept: reading a label needs the server at once; a failed send says so and the person takes the photo again
    const stored = await api.uploadFile(slug, file);
    const image = stored.variants.medium?.path ?? stored.variants.original.path;
    const read = await api.digifabReadLabel(slug, machineId, slot, stored.id);
    if (!read.ai) toast.info("No AI is connected to read the label, so the photo is kept on the new spool.");
    if (read.matches.length > 0) { setOptions(read.matches); setPicked(null); setLabelAsk(true); return; }
    const color = read.color ?? data?.printer_says?.color ?? "";
    const material = read.material ?? data?.printer_says?.type ?? "";
    setFresh({ step: !material ? "material" : !color ? "color" : "amount", material, color, colorName: read.color_name ?? "", barcode: "", image });
  };
  const fromPhoto = async (file: File) => {
    try {
      const bitmap = await createImageBitmap(file);
      const canvas = document.createElement("canvas");
      canvas.width = bitmap.width; canvas.height = bitmap.height;
      canvas.getContext("2d", { willReadFrequently: true })?.drawImage(bitmap, 0, 0);
      const { createBarcodeReader, decodeCanvasSmart } = await import("../lib/barcodeDecode");
      const code = decodeCanvasSmart(createBarcodeReader(), canvas, document.createElement("canvas")).text;
      if (code) { await scanned(code); return; }
      await readLabel(file);
    } catch (e) { fail(e); }
  };

  const photo = usePhotoPick((files) => { if (files[0]) void fromPhoto(files[0]); }, { title: "Photo of the barcode" });

  const load = async (id: string, name: string, amount?: { left?: string; grams?: number | null }, extra?: { set: string | null }) => {
    setBusy(true);
    try {
      // PRESS-ARGS: the press carries the printer, the spool, the slot and any amount the person chose; nothing else is required.
      const out = await run({ actionId: "digifab:load-on-printer", entityKind: "machines:machine", entityId: machineId, args: { part_id: id, slot, ...(amount?.grams != null ? { left_g: amount.grams } : amount?.left ? { left: amount.left } : {}) } });
      const said = out.result as { ok?: boolean; error?: string; summary?: string } | null;
      if (said?.ok === false) { toast.error(said.error || "That could not be loaded."); return false; }
      const again = await api.digifabFindSpool(slug, machineId, slot, id).catch(() => null);
      const mine = again?.matches[0];
      const clash = !!picked && !!options?.length;
      setDone({ said: said?.summary ?? `${name} is in slot ${slot}.`, write: clash || !!fresh ? (mine?.asset_id ?? null) : null, set: extra?.set ?? [nameColour(mine?.color), mine?.material].filter(Boolean).join(" ") ?? null });
      void qc.invalidateQueries({ queryKey: ["slot-question", slug, machineId, slot] });
      return true;
    } catch (e) { fail(e); return false; } finally { setBusy(false); }
  };

  const addNew = async () => {
    if (!fresh) return;
    const size = readNumber(grams);
    const name = `${fresh.material} ${fresh.colorName || nameColour(fresh.color) || ""}`.trim() || "New spool";
    setBusy(true);
    try {
      const metadata: Record<string, unknown> = { state: "open" };
      if (fresh.material) metadata.material = fresh.material;
      if (fresh.color) metadata.color = fresh.color;
      if (fresh.barcode) metadata.upc = fresh.barcode;
      const made = await api.digifabNewSpool(slug, { name, ...(fresh.image ? { image_path: fresh.image } : {}), ...(size != null ? { qty: size, unit: "g" } : {}), metadata });
      await load(made.id, name, undefined, { set: `${nameColour(fresh.color) ?? ""} ${fresh.material}`.trim() });
    } catch (e) { fail(e); setBusy(false); }
  };

  const nearby = fresh ? (data?.candidates ?? []).filter((s) => s.material === fresh.material && colorDistance(s.color, fresh.color) < 70) : [];
  const amountBox = (
    <fieldset className="space-y-2">
      <legend className="font-medium">About how much is left?</legend>
      <div className="flex flex-wrap gap-2">
        {AMOUNTS.map((a) => (
          <button key={a.id} type="button" aria-pressed={left === a.id && !grams} disabled={!!picked && picked.full_g == null}
            className={`min-h-11 rounded border px-3 ${left === a.id && !grams ? "border-accent bg-accent/10" : "border-line"}`} onClick={() => { setLeft(a.id); setGrams(""); }}>{a.label}</button>
        ))}
      </div>
      <label className="block text-sm">Or grams left <NumberInput className="input min-h-11 w-28" inputMode="decimal" min={0} value={grams} aria-label="Grams left" onChange={(e) => { setGrams(e.target.value); setLeft(""); }} /></label>
    </fieldset>
  );

  return (
    <div className="min-h-screen bg-surface text-content">
      <SkipToContent />
      <main id={MAIN_ID} className="mx-auto max-w-xl space-y-3 p-4 pb-44 pl-[max(1rem,var(--inset-left))] pr-[max(1rem,var(--inset-right))]">
        <WorkspaceLink className="inline-flex min-h-11 items-center rounded border border-line px-3 py-2" slug={slug} to={`/station/printer/${machineId}`}>The printer</WorkspaceLink>
        {q.isError && <QueryError what="This question could not be loaded." onRetry={() => void q.refetch()} />}
        {data && (
          <>
            <h1 className="text-2xl font-semibold" data-testid="slot-question-heading">{data.heading}</h1>
            <div className="flex items-start gap-3">{data.printer_says?.color && <Swatch color={data.printer_says.color} size={36} />}<p data-testid="slot-question-words">{data.words}</p></div>
            {data.now && !done && <p className="rounded border border-line px-3 py-2" data-testid="slot-now">On it now: <strong>{data.now.name}</strong></p>}

            {done ? (
              <section className="space-y-3 rounded-lg border border-line p-4" data-testid="slot-done">
                <p className="font-semibold">{done.said}</p>
                {done.write != null && <p>Write <strong>{done.write}</strong> on this spool so it is easy to tell apart.</p>}
                {done.set && <p className="text-sm text-muted">If the printer should say so too, set slot {slot} to {done.set} on the printer. {productName()} does not change the printer for you, and never moves filament.</p>}
                <div className="flex flex-wrap gap-2">
                  {next && <WorkspaceLink className="inline-flex min-h-11 items-center rounded-md bg-accent px-4 text-white" slug={slug} to={`/station/printer/${next.machine_id}/slot/${next.slot}`} data-testid="slot-next">Next: {next.printer} slot {next.slot}{data.waiting!.length > 1 ? ` (${data.waiting!.length} left)` : ""}</WorkspaceLink>}
                  <WorkspaceLink className="inline-flex min-h-11 items-center rounded border border-line px-3 py-2" slug={slug} to={`/station/printer/${machineId}`}>Back to the printer</WorkspaceLink>
                </div>
              </section>
            ) : picked ? (
              <section className="space-y-3 rounded-lg border border-line p-4" data-testid="slot-picked">
                <div className="flex items-center gap-3"><Swatch color={picked.color} image={picked.image_path} /><div><div className="font-semibold">{picked.name}</div><div className="text-sm text-muted">{spoolFacts(picked)}</div></div></div>
                {amountBox}
                <div className="flex flex-wrap gap-2">
                  <button type="button" className="rounded-md bg-accent px-4 text-white min-h-11" disabled={busy} onClick={() => void load(picked.id, picked.name, { left, grams: readNumber(grams) })}>Load on slot {slot}</button>
                  <button type="button" className="min-h-11 rounded border border-line px-3" onClick={() => { setPicked(null); setLeft(""); setGrams(""); }}>Not this one</button>
                </div>
              </section>
            ) : fresh ? (
              <section className="space-y-3 rounded-lg border border-line p-4" data-testid="slot-new">
                {fresh.step === "material" && (<>
                  <p className="font-semibold">What material is it?</p>
                  <div className="flex flex-wrap gap-2">{MATERIALS.map((m) => <button key={m} type="button" className={`min-h-11 min-w-16 rounded border px-3 ${fresh.material === m ? "border-accent bg-accent/10" : "border-line"}`} onClick={() => setFresh({ ...fresh, material: m, step: "color" })}>{m}</button>)}</div>
                </>)}
                {fresh.step === "color" && (<>
                  <p className="font-semibold">What colour?</p>
                  <ul className="grid grid-cols-4 gap-2">
                    {(data.printer_says?.color && !COMMON_COLORS.some((c) => c.hex === data.printer_says!.color) ? [{ name: data.printer_says.color_name ? `${data.printer_says.color_name[0]!.toUpperCase()}${data.printer_says.color_name.slice(1)}` : "As the printer says", hex: data.printer_says.color }] : []).concat(COMMON_COLORS).map((c) => (
                      <li key={c.hex}><button type="button" className="flex min-h-16 w-full flex-col items-center gap-1 rounded border border-line py-1" onClick={() => { const next = { ...fresh, color: c.hex, colorName: c.name === "As the printer says" ? "" : c.name }; setFresh({ ...next, step: (data.candidates ?? []).some((s) => s.material === next.material && colorDistance(s.color, next.color) < 70) ? "match" : "amount" }); }}><Swatch color={c.hex} size={36} /><span className="text-xs">{c.name}</span></button></li>
                    ))}
                  </ul>
                </>)}
                {fresh.step === "match" && (<>
                  <p className="font-semibold">Is it one of these?</p>
                  <SpoolSwatchGrid spools={nearby} onPick={(s) => { setPicked(s); setFresh(null); }} />
                  <button type="button" className="min-h-11 rounded border border-line px-3" onClick={() => setFresh({ ...fresh, step: "amount" })}>No, it is new</button>
                </>)}
                {fresh.step === "amount" && (<>
                  <div className="flex items-center gap-3"><Swatch color={fresh.color} image={fresh.image} /><div className="font-semibold">{`${fresh.material} ${fresh.colorName || nameColour(fresh.color) || ""}`.trim()}</div></div>
                  <label className="block text-sm">Roughly how much is left (grams) <NumberInput className="input min-h-11 w-28" inputMode="decimal" min={0} value={grams} aria-label="Grams left" onChange={(e) => setGrams(e.target.value)} /></label>
                  <button type="button" className="rounded-md bg-accent px-4 text-white min-h-11" disabled={busy} onClick={() => void addNew()}>Add and load on slot {slot}</button>
                </>)}
                <button type="button" className="min-h-11 rounded border border-line px-3" onClick={() => { setFresh(null); setOptions(null); }}>Back</button>
              </section>
            ) : (
              <section className="space-y-3">
                <div className="flex flex-wrap gap-2" role="group" aria-label="Material">
                  <button type="button" aria-pressed={!shownChip} className={`min-h-11 rounded-full border px-3 ${!shownChip ? "border-accent bg-accent/10" : "border-line"}`} onClick={() => setChip(null)}>All</button>
                  {materials.map((m) => <button key={m} type="button" aria-pressed={shownChip === m} className={`min-h-11 rounded-full border px-3 ${shownChip === m ? "border-accent bg-accent/10" : "border-line"}`} onClick={() => setChip(m)}>{m}</button>)}
                </div>
                <div className="flex gap-2">
                  <SearchInput wrapperClassName="flex-1" placeholder="Search or spool number" aria-label="Search spools" value={text} onChange={setText} />
                  <button type="button" className="min-h-11 rounded border border-line px-3" onClick={() => void find(text)}>Find</button>
                </div>
                {options && options.length === 0 && <p data-testid="slot-none">Nothing matches that. Add it as a new one, or try again.</p>}
                {options && options.length > 0 && <p className="font-medium" data-testid="slot-several">{labelAsk ? "Is it one of these?" : "More than one spool has that barcode. Which one is it?"}</p>}
                {labelAsk && options && options.length > 0 && <button type="button" className="min-h-11 rounded border border-line px-3" onClick={() => { setOptions(null); setLabelAsk(false); setFresh({ step: "material", material: data.printer_says?.type ?? "", color: data.printer_says?.color ?? "", colorName: "", barcode: "", image: null }); }}>No, it is new</button>}
                {grid.length === 0 && !options && (<><p className="text-muted">No spool here yet.</p>{quickColors}</>)}
                <SpoolSwatchGrid spools={options && (options.length > 1 || labelAsk) ? options : grid} onPick={setPicked} />
                {grid.length > 0 && !options && <div className="mt-6">{quickColors}</div>}
              </section>
            )}
          </>
        )}
        {photo.input}
        {data && !done && !picked && !fresh && (
          <FloatingChrome anchor="bottom" className="flex gap-2 border-t border-line bg-surface p-3" data-testid="slot-actions">
            <button type="button" className="rounded-md bg-accent text-white min-h-12 flex-1" onClick={() => setScanning(true)}>Scan</button>
            <button type="button" className="min-h-12 flex-1 rounded border border-line" onClick={photo.pick}>Photo</button>
            <button type="button" className="min-h-12 flex-1 rounded border border-line" onClick={() => setFresh({ step: "material", material: data.printer_says?.type ?? "", color: data.printer_says?.color ?? "", colorName: "", barcode: "", image: null })}>It's new</button>
          </FloatingChrome>
        )}
        <ScanOneSheet open={scanning} title={`Scan the spool for slot ${slot}`} hint="Point the camera at the barcode on the spool or its box, or at a label made for it." onCode={(c) => void scanned(c)} onClose={() => setScanning(false)} />
      </main>
    </div>
  );
}
