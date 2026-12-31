import { fieldsOfferedByName } from "./name-field-offers";
import { readStockCount } from "@cobblr/platform-contract/stock-count";
import { errorSentence } from "@cobblr/platform-web";
import type { RenewalReceiptDraft } from "@cobblr/platform-contract/record-creation";
import { moneyStorageOf } from "@cobblr/platform-contract/money";
import { CreateDraftNote, EntityThumb, LocationPicker, useCreateDraft, useNewRecordBarcode, RecordFormModal, useToast, useMoneyCurrency, ColourInput, MoneyInput, AddressPicker, fieldInputText, missingRequired, fieldDefaults, usePasteImage, isKeptOffline, KEPT_SENTENCE, NumberInput } from "@cobblr/platform-web";
// Modal to create a new part. Minimum fields only — name + qty +
// optional category/location.
//
// v0.2: catalog-aware quick-add. Type in the catalog typeahead at the
// top — the platform searches every installed catalog at once. Pick
// a hit → name + image_path pre-fill from the catalog payload, and a
// `matches → core-catalogs:entry` pairing is written after create so
// the rest of the app can hydrate matched-entry data into the row.

import { useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";
import { useNavigate } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  CatalogTypeahead,
  FieldPack,
  LabeledField,
  RelationSelect,
  MarkdownEditor,
  fieldControl,
  fieldNeed,
  fieldPackControlClass,
  MIN_COL_PX,
  valueFromInput,
  useUnits,
  type CatalogTypeaheadHit,
  type FieldType,
  type FieldRendererId,
  usePlatformWeb,
  ChoiceField,
  UsedValueInput,
  SecretInput,
  MemberSelect,
  PersonSelect,
  MoneyValueInput,
} from "@cobblr/platform-web";
import { useInventory } from "./context";
import { customFieldRows } from "./new-form-sections";
import { useFieldPresentation } from "./useFieldPresentation";
import { ParentPicker, type ParentRef } from "./ParentPicker";
import { InventoryApiError, type InvFieldDef } from "./api";
import { PART_FIELD_LABELS } from "../part-field-labels";
import { PART_NAME_MAX } from "../part-limits";
import { refusesField } from "@cobblr/platform-contract/invalid-body";

interface NewPartDialogProps {
  onClose: (created: boolean) => void;
  /** When set, called with the new part id after create instead of
   *  the default navigate-to-detail. Used by the portal shell to
   *  refresh its view in place rather than send the user to the
   *  admin shell's detail page. */
  onCreated?: (partId: string) => void;
  /** Pre-fill the form from an existing item (Duplicate). The user
   *  still reviews + saves, so it's a new row, not a silent clone.
   *  `fields` seeds the custom metadata. */
  seed?: {
    name?: string;
    qty?: number | string | null;
    unit?: string | null;
    manufacturer?: string | null;
    cost?: number | string | null;
    category_id?: string | null;
    location_id?: string | null;
    fields?: Record<string, unknown> | null;
    parent?: ParentRef | null;
  };
}

// Common quantity units, surfaced as type-ahead suggestions on the Unit field
// (a datalist — still free text, so nothing is constrained). Covers everyday
// inventory + medication units, since "each" alone was too thin (feedback).
const UNIT_SUGGESTIONS = [
  "each", "pcs", "pack", "box", "set", "pair",  // VOCAB-ENUMERATION OK: a coincidence of spelling, not a field role
  "tablet", "capsule", "pill", "ml", "L", "drop", "puff", "spray", "patch", "dose", "sachet",
  "mg", "mcg", "g", "kg", "IU", "unit",
  "m", "cm", "ft", "roll", "sheet",
];

// GATED-BY: its openers, the list's New and a part's Duplicate, ask inventory:create-part.
export function NewPartDialog({ onClose, onCreated, seed }: NewPartDialogProps) {
  const { api, instance, entityKind, itemNoun, qtyUnit, parent, basePath, orgSlug, recordTemplates, receiptDraft } = useInventory();
  const toast = useToast();
  // Native-field presentation: a bundle/config relabels + hides natives on the
  // create form too (the Yarn instance hides category/location/etc.). Scoped to
  // the instance kind so each instance's create form shows only its fields.
  const fp = useFieldPresentation(entityKind);
  const navigate = useNavigate();
  const cats = useQuery({ queryKey: ["inventory-categories"], queryFn: () => api.listCategories() });
  // Does any installed catalog bind to inventory:part? If so, show the
  // quick-match typeahead even on a skinned instance (Lego Sets is the point —
  // the instance IS the catalog-backed thing). Instances in a workspace with no
  // such catalog (a lone Yarn stash) still get the clean, matchless form.
  const catalogsQ = useQuery({
    queryKey: ["catalogs-bound-inventory-part", orgSlug],
    queryFn: () => api.listCatalogs(),
    staleTime: 60_000,
  });
  const hasBoundCatalog = (catalogsQ.data?.items ?? []).some((c) => {
    const b = c.schema?.bindable_to_kinds;
    // Omitted → binds to everything; array → must include the kind.
    return b == null || (Array.isArray(b) && b.includes("inventory:part"));
  });
  // The instance's custom fields (yarn: colour, fibre, weight, …) — promoted
  // INTO the create form so the user fills them at creation, not after.
  const fieldDefs = useQuery({
    queryKey: ["platform-field-defs", orgSlug, entityKind, "effective"],
    queryFn: () => api.listFieldDefs(entityKind, true),
    staleTime: 60_000,
  });
  const customFields = (fieldDefs.data?.items ?? [])
    // computed = derived every read; server_managed = stamped server-side.
    // Neither has anything to set at creation — no input.
    .filter((d) => d.type !== "computed" && !d.server_managed)
    .sort((a, b) => a.position - b.position);
  // The instance's PREFERRED catalog: the one whose field_map fills the most of
  // this instance's own fields (Lego Sets fields ← the Rebrickable sets
  // catalog). Floats that catalog's hits to the top of the quick-match so a Sets
  // form leads with sets, not minifigs. Derived — no per-instance config to
  // seed; the binding IS the field_map the instance's fields already declare.
  const preferredCatalogId = useMemo(() => {
    const fieldNames = new Set(customFields.map((f) => f.name));
    if (fieldNames.size === 0) return undefined;
    let best: { id: string; score: number } | undefined;
    for (const c of catalogsQ.data?.items ?? []) {
      const targets = Object.values(c.schema?.field_map ?? {});
      const score = targets.filter((t) => fieldNames.has(t)).length;
      if (score > 0 && (!best || score > best.score)) best = { id: c.id, score };
    }
    return best?.id;
  }, [catalogsQ.data, customFields]);

  const [matched, setMatched] = useState<CatalogTypeaheadHit | null>(null);
  const queryClient = useQueryClient();
  const addAnotherRequested = useRef(false);
  const form = useRef<HTMLFormElement>(null);
  const [name, setName] = useState(seed?.name ?? "");
  const [qty, setQty] = useState(seed?.qty != null ? String(seed.qty) : "1");
  // Counted or guessed at. The SAME number field either way: what changes is
  // what the number means, which is the whole idea behind assortments. A bin of
  // jumbled adapters is "roughly 50", and pretending that is a count is the lie
  // this avoids. See docs/design-decisions/assorted-contents.md.
  const [estimated, setEstimated] = useState(false);
  const [unit, setUnit] = useState(seed?.unit ?? qtyUnit ?? "each");
  const units = useUnits();
  // The unit when the field was focused — so changing g→kg converts the qty
  // once on blur (not on every keystroke while typing "kg"). (e55169b1)
  const unitAtFocus = useRef(unit);
  const [categoryId, setCategoryId] = useState(seed?.category_id ?? "");
  const [barcodeCategory, setBarcodeCategory] = useState("");
  const [locationId, setLocationId] = useState(seed?.location_id ?? "");
  const [manufacturer, setManufacturer] = useState(seed?.manufacturer ?? "");
  const mainCurrency = useMoneyCurrency();
  const [costCurrency, setCostCurrency] = useState(mainCurrency);
  const [cost, setCost] = useState<number | null>(seed?.cost != null && Number.isFinite(Number(seed.cost)) ? Number(seed.cost) : null);
  const receiptArea = useRef<HTMLDetailsElement>(null);
  const [selectedTemplate, setSelectedTemplate] = useState("");
  const [selectedReceipt, setSelectedReceipt] = useState("");
  const [receipt, setReceipt] = useState<RenewalReceiptDraft | null>(null);
  const [readingReceipt, setReadingReceipt] = useState(false);
  const receiptItems = useQuery({ queryKey: ["receipt-draft-inbox", orgSlug], queryFn: () => api.receiptItems(), enabled: !!receiptDraft });
  async function readReceipt(source: { file_id?: string; inbox_id?: string }) {
    if (!receiptDraft) return;
    setReadingReceipt(true); setError(null);
    try {
      const draft = await api.renewalDraft(source, entityKind, receiptDraft);
      setReceipt(draft); setName(draft.name); setMeta(m => ({ ...m, ...draft.fields }));
    } catch (e) { setError(errorSentence(e, "Couldn't draft from this receipt")); }
    finally { setReadingReceipt(false); }
  }
  async function uploadAndDraft(file: File) {
    setReadingReceipt(true); setError(null);
    try { const uploaded = await api.uploadReceipt(file); await readReceipt({ file_id: uploaded.id }); }
    catch (err) { setError(errorSentence(err, "Couldn't read the receipt")); }
    finally { setReadingReceipt(false); }
  }
  usePasteImage(receiptArea, { enabled: !!receiptDraft && !readingReceipt, accept: "image/*,application/pdf,text/plain,text/csv", onFiles: files => { if (files[0]) void uploadAndDraft(files[0]); } });
  const [meta, setMeta] = useState<Record<string, unknown>>(seed?.fields ?? {});
  // The role's defaults, under anything already there: a scan's value and what
  // the person types both win.
  const roleDefaults = JSON.stringify(fieldDefaults(customFields));
  useEffect(() => {
    setMeta((m) => ({ ...(JSON.parse(roleDefaults) as Record<string, unknown>), ...m }));
  }, [roleDefaults]);
  const [barcodeImage, setBarcodeImage] = useState("");
  const [parentRef, setParentRef] = useState<ParentRef | null>(seed?.parent ?? null);
  const [printLabel, setPrintLabel] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [nameError, setNameError] = useState<string | null>(null);
  // Required fields left empty: asked about once, then saved anyway if the
  // person says so. A create is never refused for them (capture first).
  const [askedMissing, setAskedMissing] = useState<string[] | null>(null);
  // What is typed into a blank new part survives a reload, a tab the phone
  // dropped, or a stray close, per workspace and person, until it is created
  // (#4115, useCreateDraft). A form opened with a seed (a scan, a receipt) has
  // its own source and keeps no draft.
  const { getToken } = useInventory();
  const keptFields = (values: Record<string, unknown>) => Object.fromEntries(customFields
    .filter(def => def.type !== "secret" && Object.hasOwn(values, def.name))
    .map(def => [def.name, values[def.name]]));
  const draft = useCreateDraft({
    form: `inventory:new-part:${instance ?? ""}`,
    slug: orgSlug,
    token: getToken(),
    open: !seed && !receipt && fieldDefs.isSuccess,
    values: { name, qty, unit, categoryId, locationId, manufacturer, cost, costCurrency, meta: JSON.stringify(keptFields(meta)), estimated },
    empty: { name: "", qty: "1", unit: qtyUnit ?? "each", categoryId: "", locationId: "", manufacturer: "", cost: null, costCurrency: mainCurrency, meta: "{}", estimated: false },
    restore: (v) => {
      try {
        const fields: unknown = JSON.parse(v.meta || "{}");
        setMeta(fields && typeof fields === "object" && !Array.isArray(fields) ? keptFields(fields as Record<string, unknown>) : {});
      } catch { setMeta({}); }
      setEstimated(v.estimated === true);
      setName(String(v.name ?? ""));
      setQty(String(v.qty ?? "1"));
      setUnit(String(v.unit ?? qtyUnit ?? "each"));
      setCategoryId(String(v.categoryId ?? ""));
      setLocationId(String(v.locationId ?? ""));
      setManufacturer(String(v.manufacturer ?? ""));
      setCost(typeof v.cost === "number" ? v.cost : null);
      setCostCurrency(typeof v.costCurrency === "string" ? v.costCurrency : mainCurrency);
    },
  });
  const { appMode } = usePlatformWeb();

  const barcode = useNewRecordBarcode({ kind: entityKind, fields: customFields, metadata: meta, setMetadata: setMeta, showFields: false, natives: [
    { name: "name", label: "Name", key: "title", value: name, setValue: setName },
    { name: "manufacturer", label: fp.label("manufacturer", "Brand"), key: "brand", value: manufacturer, setValue: setManufacturer },
    { name: "image_path", label: "Photo", key: "image_url", value: barcodeImage || (matched ? pickImageFromPayload(matched.payload) ?? "" : ""), setValue: setBarcodeImage },
    { name: "category", label: fp.label("category", "Category"), key: "category", value: categoryId || barcodeCategory, setValue: (change) => {
      if (categoryId || barcodeCategory) return;
      const candidate = typeof change === "function" ? change("") : change;
      const existing = cats.data?.items.find((c) => c.name.toLowerCase() === candidate.toLowerCase());
      if (existing) setCategoryId(existing.id);
      else setBarcodeCategory(candidate);
    } },
  ] });

  function pickImageFromPayload(payload: Record<string, unknown>): string | null {
    for (const k of ["img_url", "image_url", "image", "thumbnail"]) {
      const v = payload[k];
      if (typeof v === "string" && v.length > 0) return v;
    }
    return null;
  }

  // When the user picks a catalog hit, pre-fill any blank fields. We
  // never overwrite something the user already typed — they may have
  // started entering a custom name and then matched to refine the
  // image without losing their work.
  function handleMatch(hit: CatalogTypeaheadHit | null) {
    setMatched(hit);
    if (!hit) return;
    if (!name.trim()) setName(hit.title);
    // Prefill the instance's fields the catalog declares a mapping for (Lego
    // Sets → set_number / theme / year / piece_count). Blanks only — never
    // clobber something the user already typed. The map lives on the catalog
    // (schema.field_map: { catalogPayloadKey: instanceFieldName }).
    const map = hit.field_map;
    if (map) {
      const payload = hit.payload as Record<string, unknown>;
      setMeta((m) => {
        const next = { ...m };
        for (const [catKey, fieldName] of Object.entries(map)) {
          const v = payload[catKey];
          const cur = next[fieldName];
          if (v != null && v !== "" && (cur == null || cur === "")) next[fieldName] = v;
        }
        return next;
      });
    }
  }

  async function queueQrLabel(partId: string, displayName: string) {
    // Two-step cross-module call: mint a QR navigate-token from
    // labels' QR endpoint, then enqueue a label in the labels module
    // pointing at it. Both flow through the typed inventory client
    // so failures throw InventoryApiError instead of vanishing.
    try {
      const tok = await api.mintQrToken({
        entity_kind: "inventory:part",
        entity_id: partId,
        mode: "navigate",
        auth: "session",
      });
      await api.enqueueLabel({
        module_name: "inventory",
        entity_type: "part",
        entity_id: partId,
        qr_payload: tok.scan_url,
        description: displayName,
        qty: 1,
      });
    } catch (e) {
      // Non-fatal: the part was created, and opens. The label they asked for
      // did not queue, so say it, or they wait at the printer for nothing.
      toast.error(`${displayName} was created, but its label did not queue. ${errorSentence(e, "")} Print it from the ${itemNoun.toLowerCase()}'s page.`.replace(/\s+/g, " ").trim());
    }
  }

  async function submit(e: FormEvent, anyway = false) {
    e.preventDefault();
    if (form.current && !form.current.reportValidity()) return;
    if (!anyway) addAnotherRequested.current = !seed && !receipt && (e.nativeEvent as SubmitEvent).submitter?.getAttribute("name") === "add-another";
    const addAnother = addAnotherRequested.current;
    if (barcode.blocked) return;
    const count = readStockCount(qty, typeof navigator === "undefined" ? undefined : navigator.language);
    if (count.count === null) {
      setError("Write a count, such as 200 or about 200.");
      return;
    }
    const missing = missingRequired(customFields, meta).map((d) => d.display_label);
    if (missing.length > 0 && !anyway) {
      setAskedMissing(missing);
      return;
    }
    setAskedMissing(null);
    setBusy(true);
    setError(null);
    try {
      const imageFromMatch = barcodeImage || (matched ? pickImageFromPayload(matched.payload) : null);
      const category = categoryId || cats.data?.items.find((c) => c.name.toLowerCase() === barcodeCategory.toLowerCase())?.id || (barcodeCategory ? (await api.createCategory({ name: barcodeCategory })).id : null);
      const metadata = { ...meta };
      if (receipt?.vendor && !metadata[receipt.vendor_field]) metadata[receipt.vendor_field] = (await api.createLinkedRecord(receipt.vendor_kind, receipt.vendor)).id;
      const part = await api.createPart({
        name: name.trim(),
        // An estimate is NOT a quantity. Writing the guess into qty would make
        // it arithmetic downstream (stock levels, reorder points, burn rate),
        // so the count stays 0 and the number goes where it means "roughly".
        qty: estimated || count.estimate ? 0 : count.count,
        ...(estimated || count.estimate ? { approximate_qty: count.count } : {}),
        unit: unit.trim() || "each",
        category_id: category,
        location_id: locationId || null,
        manufacturer: manufacturer.trim() || null,
        // `cost` is number-or-omitted on the server (not nullable) — only
        // send it when the user typed one, else leave it off entirely.
        ...(cost == null ? {} : { cost }),
        // The instance's custom fields (colour, fibre, weight, …) filled in
        // the form go straight onto the new item.
        metadata: Object.assign({}, metadata, cost == null ? {} : { money_currency_cost: costCurrency }),
        // Stamp the matched catalog's image so the list row shows it
        // immediately. (Hydration would still find it via the pairing,
        // but this avoids the join cost on every list render.)
        image_path: imageFromMatch,
      });
      if (receipt?.file_id) {
        try {
          await api.attachReceipt(receipt.file_id, part.id);
        } catch (e) {
          toast.error(`Created, but the receipt did not attach. ${errorSentence(e, "")} Attach it from the record's page.`.replace(/\s+/g, " ").trim());
        }
      }
      // Write the pairing AFTER create — needs the part id. Failure
      // here is non-fatal: the part exists, only the binding is
      // missing. The user can still hit "Match to catalog" from the
      // detail page.
      if (matched) {
        try {
          await api.createMatchPairing(part.id, matched.id);
        } catch (e) {
          console.error("[NewPartDialog] match pairing failed", e);
          toast.error(`Created, but the catalog match did not save. ${errorSentence(e, "")} Use Match to catalog on its page.`.replace(/\s+/g, " ").trim());
        }
      }
      // Link this unit to its parent "type" (the `instance-of` pairing) — same
      // post-create timing as the catalog match, and equally non-fatal.
      if (parent && parentRef) {
        try {
          await api.createParentPairing(part.id, parentRef.id);
        } catch (e) {
          console.error("[NewPartDialog] parent pairing failed", e);
          toast.error(`Created, but it was not linked to ${parentRef.name}. ${errorSentence(e, "")}`.replace(/\s+/g, " ").trim());
        }
      }
      if (printLabel) {
        try {
          const displayName =
            "asset_id" in part && (part as { asset_id: number }).asset_id != null
              ? `#${String((part as { asset_id: number }).asset_id).padStart(3, "0")} ${name.trim()}`
              : name.trim();
          await queueQrLabel(part.id, displayName);
        } catch {
          /* non-fatal */
        }
      }
      draft.clear();
      if (addAnother) {
        setName("");
        setNameError(null);
        setSelectedTemplate("");
        setMatched(null);
        setBarcodeImage("");
        setBarcodeCategory("");
        setParentRef(null);
        setMeta(current => {
          const next = { ...current };
          if (barcode.barcodeName) delete next[barcode.barcodeName];
          return next;
        });
        void queryClient.invalidateQueries({ queryKey: ["inventory-parts"] });
        void queryClient.invalidateQueries({ queryKey: ["inventory-facets", orgSlug] });
        toast.success(`${itemNoun} created. Ready for another.`);
        return;
      }
      onClose(true);
      if (onCreated) {
        onCreated(part.id);
      } else {
        navigate(`${basePath}/parts/${part.id}`);
      }
    } catch (err) {
      // Offline, the part is kept on this device and goes by itself when the
      // connection returns: said, and the form closes (#8637).
      if (isKeptOffline(err)) {
        // The create itself is kept now (it goes when the connection is back): the draft is done.
        draft.clear();
        toast.info(`${name.trim()}: ${KEPT_SENTENCE}`);
        onClose(false);
        return;
      }
      // A refusal of the name is said beside the Name field; anything else below the form.
      if (err instanceof InventoryApiError && refusesField(err.details, "name")) setNameError(errorSentence(err));
      else setError(errorSentence(err, `Couldn't create ${itemNoun.toLowerCase()}`));
    } finally {
      setBusy(false);
    }
  }

  // The instance's own fields as the Form layout page arranged them, headings and all (#7894).
  const customRows = customFieldRows(customFields, fieldDefs.data?.sections, barcode.barcodeName);
  const nameOffers = fieldsOfferedByName(name, customFields, meta);

  return (
    <RecordFormModal open onClose={() => onClose(false)} title={`New ${itemNoun.toLowerCase()}`} dismissOnBackdrop={false}>
      <form ref={form} onSubmit={submit} className="space-y-3" data-touch-legible>
        <CreateDraftNote draft={draft} />
        {nameOffers.length > 0 && <div className="rounded-md border border-line p-3 text-sm"><p>From the name: {nameOffers.map(o => `${o.def.display_label}: ${o.value}`).join(", ")}</p><button type="button" className="underline" onClick={() => setMeta(current => {
          const next = { ...current };
          for (const offer of nameOffers) if (next[offer.def.name] == null || next[offer.def.name] === "") next[offer.def.name] = offer.value;
          return next;
        })}>Fill these empty fields</button></div>}
        {!!recordTemplates?.length && <label className="block text-sm">Starter template<select aria-label="Starter template" className={"input " + fieldPackControlClass} value={selectedTemplate} onChange={e => {
          setSelectedTemplate(e.target.value);
          const template = recordTemplates[Number(e.target.value)];
          if (template) setMeta(m => ({ ...m, ...template.fields }));
        }}><option value="">Choose a template (optional)</option>{recordTemplates.map((t, i) => <option key={t.label} value={i}>{t.label}</option>)}</select></label>}
        {receiptDraft && <details ref={receiptArea} className="rounded-lg border border-line p-3"><summary className="cursor-pointer text-sm text-accent">Draft from a receipt or invoice</summary><div className="space-y-3 mt-3">
          <label className="block text-sm">Scan or choose a receipt<input aria-label="Receipt or invoice" type="file" className="mt-1 block w-full min-w-0 text-sm" accept="image/*,application/pdf,text/plain,text/csv" disabled={readingReceipt} onChange={async e => {
            const file = e.target.files?.[0]; if (!file) return;
            await uploadAndDraft(file);
          }} /></label>
          <label className="block text-sm">Forwarded receipt<select aria-label="Forwarded receipt" disabled={readingReceipt} value={selectedReceipt} className={"input " + fieldPackControlClass} onChange={e => { setSelectedReceipt(e.target.value); if (e.target.value) void readReceipt({ inbox_id: e.target.value }); }}><option value="">Choose from the scan inbox</option>{(receiptItems.data?.items ?? []).filter(r => r.source_kind === "receipt").map(r => <option key={r.id} value={r.id}>{r.suggested_name ?? "Receipt"}</option>)}</select></label>
          {readingReceipt && <p role="status" className="text-sm">Reading receipt...</p>}
          {receipt && <p className="text-sm">Draft ready. Check the vendor, amount, billing cycle and renewal date before saving.{receipt.vendor && !meta[receipt.vendor_field] ? ` Vendor: ${receipt.vendor}. Saving will add it to the linked vendors.` : ""}</p>}
        </div></details>}
        {barcode.controls}
        {barcodeImage && <div className="flex items-center gap-2"><EntityThumb src={barcodeImage} alt="Photo from barcode" size={96} /><button type="button" className="text-sm text-accent underline" onClick={() => setBarcodeImage("")}>Remove photo</button></div>}
        {/* Catalog matching: always on the base inventory; on a skinned
            instance only when a catalog actually binds to inventory:part (Lego
            Sets → Rebrickable). Instances with nothing to match against stay
            clean — no empty field. */}
        {(!instance || hasBoundCatalog) && (
          <Field label="Match to a catalog (optional)">
            <CatalogTypeahead
              selected={matched}
              onSelect={handleMatch}
              search={(q) => api.searchCatalogs(q, 20, preferredCatalogId)}
              placeholder="Search a catalog…"
            />
          </Field>
        )}
        <Field label="Name">
          <input
            autoFocus
            required
            value={name}
            maxLength={PART_NAME_MAX}
            aria-invalid={nameError ? true : undefined}
            aria-describedby={nameError || name.length > PART_NAME_MAX - 20 ? "new-part-name-note" : undefined}
            onChange={(e) => { setName(e.target.value); setNameError(null); }}
            placeholder={matched ? matched.title : `Name this ${itemNoun.toLowerCase()}`}
            className="input"
          />
          {/* The limit is said before it is reached, and a refusal that names
              this field is said here, beside it (#7592). */}
          {nameError ? (
            <p id="new-part-name-note" role="alert" data-testid="name-error" className="mt-1 text-xs text-ember-600 dark:text-ember-300">{nameError}</p>
          ) : name.length > PART_NAME_MAX - 20 ? (
            <p id="new-part-name-note" className="mt-1 text-xs text-muted dark:text-slate-400">{name.length} of {PART_NAME_MAX} characters</p>
          ) : null}
        </Field>
        {/* Everything below the name is packed from what each field needs
            (#3067): a wide modal uses its width, a phone gets two columns,
            and a long field (the type picker, rich text) takes the row. */}
        <FieldPack
          className="gap-y-3"
          items={[
            !fp.hidden("qty")
              ? {
                  need: fieldNeed("native:qty", { control: "number", label: estimated ? "Roughly how many" : fp.label("qty", PART_FIELD_LABELS.qty) }),
                  node: (
                    <Field label={estimated ? "Roughly how many" : fp.label("qty", PART_FIELD_LABELS.qty)}>
                      <input type="text" inputMode="decimal" autoComplete="off" value={qty} onChange={(e) => setQty(e.target.value)} className={"input " + fieldPackControlClass} />
                    </Field>
                  ),
                }
              : null,
            !fp.hidden("qty")
              ? {
                  need: fieldNeed("native:estimated", { control: "checkbox", label: "I have not counted these" }),
                  node: (
                    <label className="flex min-h-[38px] items-center gap-1.5 text-xs text-muted">
                      <input type="checkbox" checked={estimated} onChange={(e) => setEstimated(e.target.checked)} />
                      I have not counted these
                    </label>
                  ),
                }
              : null,
            !fp.hidden("unit")
              ? {
                  need: fieldNeed("native:unit", { control: "text", label: fp.label("unit", "Unit") }),
                  node: (
                    <Field label={fp.label("unit", "Unit")}>
                      <input
                        value={unit}
                        onChange={(e) => setUnit(e.target.value)}
                        onFocus={() => {
                          unitAtFocus.current = unit;
                        }}
                        onBlur={() => {
                          const n = Number(qty);
                          const c = Number.isFinite(n) ? units.convert(n, unitAtFocus.current, unit) : null;
                          if (c != null) setQty(String(c));
                        }}
                        list="part-unit-options"
                        className={"input " + fieldPackControlClass}
                      />
                      <datalist id="part-unit-options">
                        {UNIT_SUGGESTIONS.map((u) => (
                          <option key={u} value={u} />
                        ))}
                      </datalist>
                    </Field>
                  ),
                }
              : null,
            // Parent / "type" link: when this instance's items belong to a type
            // in another instance (Spool -> Filament type), pick it here; the
            // `instance-of` pairing is written after create.
            parent
              ? {
                  need: fieldNeed("native:parent", { control: "relation", label: parent.label ?? "Type" }),
                  node: (
                    <Field label={parent.label ?? "Type"}>
                      <ParentPicker instance={parent.instance} value={parentRef} onChange={setParentRef} placeholder={`Search ${parent.label?.toLowerCase() ?? "type"}…`} />
                    </Field>
                  ),
                }
              : null,
            // The instance's own fields, promoted into create (the whole point
            // of a skinned instance: fill yarn fields here, not after). Each
            // asks the packer for what its control needs.
            ...customRows.flatMap(({ f, heading }) => [
              // A section's heading takes its own row, above its first field.
              heading ? { need: { key: `section:${heading.id}`, minPx: MIN_COL_PX, full: true }, node: <SectionHeading name={heading.name} /> } : null,
              {
                need: fieldNeed(f.name, {
                  control: fieldControl({ type: f.type as FieldType, renderer: f.renderer as FieldRendererId | null, choices: f.choices, server_managed: f.server_managed }),
                  label: f.display_label,
                  choices: f.choices,
                  help: f.help,
                }),
                node: <CustomFieldInput key={f.id} def={f} value={meta[f.name]} onChange={(v) => setMeta((m) => ({ ...m, [f.name]: v }))} />,
              },
            ]),
            // Brand + Price: natives that belong on the first create modal, not
            // buried in the full-size editor. Relabelled per instance via fp
            // (Yarn: "Brand" / "Price"); an instance can still hide either.
            !fp.hidden("manufacturer")
              ? {
                  need: fieldNeed("native:manufacturer", { control: "text", label: fp.label("manufacturer", "Brand") }),
                  node: (
                    <Field label={fp.label("manufacturer", "Brand")}>
                      <UsedValueInput kind={entityKind} field="manufacturer" label={fp.label("manufacturer", "Brand")} value={manufacturer} onCommit={(v) => setManufacturer(v ?? "")} live className={fieldPackControlClass} />
                    </Field>
                  ),
                }
              : null,
            !fp.hidden("cost")
              ? {
                  need: fieldNeed("native:cost", { control: "money", label: fp.label("cost", "Price") }),
                  node: (
                    <Field label={fp.label("cost", "Price")}>
                      <MoneyInput currency={costCurrency} onCurrencyChange={setCostCurrency} value={cost} storage="amount" live onCommit={setCost} ariaLabel={fp.label("cost", "Price")} className={fieldPackControlClass} />
                    </Field>
                  ),
                }
              : null,
            // VOCAB-ENUMERATION OK: a coincidence of spelling, not a field role
            !fp.hidden("category")
              ? {
                  need: fieldNeed("native:category", { control: "choice", label: fp.label("category", "Category"), choices: (cats.data?.items ?? []).map((c) => c.name) }),
                  node: (
                    <Field label={fp.label("category", "Category")}>
                      <select value={categoryId || (barcodeCategory ? "barcode-category" : "")} onChange={(e) => { setCategoryId(e.target.value === "barcode-category" ? "" : e.target.value); if (e.target.value !== "barcode-category") setBarcodeCategory(""); }} className={"input " + fieldPackControlClass}>
                        <option value=""> - none - </option>
                        {barcodeCategory && <option value="barcode-category">{barcodeCategory}</option>}
                        {cats.data?.items.map((c) => (
                          <option key={c.id} value={c.id}>
                            {c.name}
                          </option>
                        ))}
                      </select>
                    </Field>
                  ),
                }
              : null,
            // VOCAB-ENUMERATION OK: a coincidence of spelling, not a field role
            !fp.hidden("location")
              ? {
                  need: fieldNeed("native:location", { control: "picker", label: fp.label("location", "Location") }),
                  node: (
                    <Field label={fp.label("location", "Location")}>
                      <LocationPicker value={locationId || null} onChange={(id) => setLocationId(id ?? "")} />
                    </Field>
                  ),
                }
              : null,
          ]}
        />
        {/* QR-label printing is a platform/maker feature — hide it in a locked
            managed app (a yarn consumer has no label printer). */}
        {!appMode && (
          <label className="flex items-center gap-2 text-xs text-content dark:text-mortar-200 cursor-pointer pt-1">
            <input
              type="checkbox"
              checked={printLabel}
              onChange={(e) => setPrintLabel(e.target.checked)}
              className="accent-cobble-500"
            />
            Print a label for it once it is saved
          </label>
        )}
        {askedMissing && (
          <div role="alert" className="text-xs rounded-md px-3 py-2 bg-amber-50 text-amber-900 dark:bg-amber-950/40 dark:text-amber-200 space-y-2">
            <p>
              {askedMissing.join(", ")} {askedMissing.length === 1 ? "is" : "are"} required. Fill {askedMissing.length === 1 ? "it" : "them"} in, or save now and add {askedMissing.length === 1 ? "it" : "them"} later.
            </p>
            <button
              type="button"
              onClick={(e) => void submit(e as unknown as FormEvent, true)}
              className="rounded-md border border-amber-300 dark:border-amber-800 px-2 py-1 font-medium hover:bg-amber-100 dark:hover:bg-amber-900/40"
            >
              Save anyway
            </button>
          </div>
        )}
        {error && (
          <div className="text-xs text-ember-500 bg-ember-50 rounded-md px-3 py-2">{error}</div>
        )}
        {/* As wide as its words before it grows, so larger text puts a button on
            the next line: thirds of a phone gave "Create and add another" six lines. */}
        <div className="flex flex-wrap gap-2 pt-2">
          <button
            type="button"
            onClick={() => onClose(false)}
            className="flex-auto min-w-min rounded-md border border-line dark:border-slate-700 text-sm text-content dark:text-mortar-200 hover:bg-subtle dark:bg-slate-800/70 transition px-3 py-2"
          >
            Cancel
          </button>
          {!seed && !receipt && <button type="submit" name="add-another" disabled={busy || barcode.blocked || !name.trim()} className="flex-auto min-w-min rounded-md border border-line px-3 py-2 text-sm disabled:opacity-50">Create and add another</button>}
          <button
            type="submit"
            disabled={busy || barcode.blocked || !name.trim()}
            className="flex-auto min-w-min rounded-md bg-slate-700 hover:bg-slate-600 text-mortar-50 text-sm font-medium px-3 py-2 transition disabled:opacity-50"
          >
            {busy ? "…" : "Create"}
          </button>
        </div>
      </form>
    </RecordFormModal>
  );
}

/** The caption over a control: the shared one, so this form's labels and a
 *  record page's read the same. */
const Field = LabeledField;

/** Renders one custom-field input on the create form, by the field def's type:
 *  a colour-swatch picker for `color-hex`, an add-as-you-go dropdown for
 *  `choices`, then number/date/checkbox/text. */
export function CustomFieldInput({
  def,
  value,
  onChange,
}: {
  def: InvFieldDef;
  value: unknown;
  onChange: (v: unknown) => void;
}) {
  const s = fieldInputText(def, value);
  // The text as typed, beside the typed value the form holds: a number field
  // stores a number (valueFromInput), and "1." on the way to "1.5" must not
  // be re-rendered as "1" under the person's cursor. A value set from outside
  // (a catalog match filling blanks) replaces the draft.
  const [draft, setDraft] = useState(s);
  useEffect(() => {
    if (valueFromInput(def, draft) !== value && s !== draft) setDraft(s);
  }, [value]);
  const help = def.help ? (
    <p className="text-[11px] text-faint dark:text-slate-500 leading-snug mt-1">{def.help}</p>
  ) : null;

  // Shared control decision (see fieldControl) so this create form and the
  // detail-page edit panel can't pick different controls for the same field.
  const control = fieldControl({
    ...def,
    type: def.type as FieldType,
    renderer: def.renderer as FieldRendererId | null,
    choices: def.choices,
    server_managed: def.server_managed,
    learns: def.learns,
  });

  // Server-managed: nothing to set at creation (also filtered upstream —
  // belt-and-braces so a future caller can't render a lying input).
  if (control === "server-managed" || control === "computed") return null;
  const label = def.required ? `${def.display_label} *` : def.display_label;
  if (control === "secret") {
    return <Field label={label}><SecretInput secret what={def.display_label} value={s} onChange={(e) => onChange(e.target.value || null)} />{help}</Field>;
  }
  if (control === "member" || control === "person") {
    const Picker = control === "member" ? MemberSelect : PersonSelect;
    return <Field label={label}><Picker value={value} label={def.display_label} onChange={onChange} />{help}</Field>;
  }
  if (control === "address") {
    return <Field label={label}><AddressPicker label={def.display_label} value={value} startEditing onCommit={onChange} />{help}</Field>;
  }
  if (control === "money") {
    return <Field label={label}><MoneyValueInput value={value} storage={moneyStorageOf(def) ?? "amount"} live onCommit={onChange} ariaLabel={def.display_label} />{help}</Field>;
  }
  // Relation: the same shared picker the detail panel uses.
  if (control === "relation") {
    return (
      <Field label={def.required ? `${def.display_label} *` : def.display_label}>
        <RelationSelect
          refKind={def.ref_kind ?? ""}
          label={def.display_label}
          value={value}
          onChange={(v) => onChange(v)}
        />
        {help}
      </Field>
    );
  }

  // Colour: a real swatch picker (type a hex/name OR pick from the OS picker).
  if (control === "color") {
    return (
      <Field label={def.required ? `${def.display_label} *` : def.display_label}>
        <div className="flex flex-wrap items-center gap-2">
          <ColourInput value={s} onPreview={onChange} onCommit={onChange} label={def.required ? `${def.display_label} *` : def.display_label} />
          <input
            type="text"
            value={s}
            onChange={(e) => onChange(e.target.value || null)}
            placeholder="#hex or a colour name"
            className="input flex-1"
          />
        </div>
        {help}
      </Field>
    );
  }

  if (control === "choice") {
    return <ChoiceInput def={def} value={s} onChange={onChange} help={help} />;
  }
  // Rich text — the same Markdown editor the detail panel uses.
  if (control === "markdown") {
    return (
      <Field label={def.required ? `${def.display_label} *` : def.display_label}>
        <MarkdownEditor value={s} ariaLabel={def.display_label} onChange={(v) => onChange(v === "" ? null : v)} />
        {help}
      </Field>
    );
  }
  if (control === "checkbox") {
    return (
      <div>
        <label className="flex items-center gap-2 text-sm text-content dark:text-mortar-200 cursor-pointer">
          <input
            type="checkbox"
            checked={value === true || value === "true"}
            onChange={(e) => onChange(e.target.checked)}
            className="accent-cobble-500"
          />
          {def.display_label}
        </label>
        {help}
      </div>
    );
  }
  // number / date / url / text (computed fields are filtered out upstream)
  const inputTypes: Record<typeof control, string> = { number: "number", date: "date", url: "url", text: "text" };
  const inputType = inputTypes[control];
  return (
    <Field label={def.required ? `${def.display_label} *` : def.display_label}>
      <NumberInput
        unit={def.unit}
        type={inputType}
        step={control === "number" ? "any" : undefined}
        value={draft}
        onChange={(e) => {
          setDraft(e.target.value);
          onChange(valueFromInput(def, e.target.value));
        }}
        className="input"
      />
      {help}
    </Field>
  );
}

/** A choice field on the create form: the one picker (ChoiceField), its value
 *  held by the form until Create. A name the person types that is not on the
 *  list is remembered as a choice when the field learns, with an Undo. */
function ChoiceInput({
  def,
  value,
  onChange,
  help,
}: {
  def: InvFieldDef;
  value: string;
  onChange: (v: unknown) => void;
  help: ReactNode;
}) {
  const { entityKind } = useInventory();
  const label = def.required ? `${def.display_label} *` : def.display_label;
  return (
    <Field label={label}>
      <ChoiceField
        def={{ ...def, entity_kind: def.entity_kind ?? entityKind }}
        kind={entityKind}
        value={value}
        onCommit={(v) => onChange(v)}
        live
      />
      {help}
    </Field>
  );
}

/** A Form layout section's heading over its fields, as the record panel draws it. */
function SectionHeading({ name }: { name: string }) {
  return (
    <div data-testid="field-section-heading" className="mt-1 border-b border-line pb-1 text-[10px] uppercase tracking-widest text-muted dark:border-slate-700 dark:text-slate-400">
      {name}
    </div>
  );
}
