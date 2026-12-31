// What the card says about a waiting item's product fields: which value came
// from which site, what a photo of the label would answer, and whether an AI
// would fill more. It reads the list's own fields and stamps, never what kind
// of thing the item is.

import { useEffect } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { fieldProvenanceOf } from "@cobblr/platform-contract/acquisition-source";
import { humanFieldLabel } from "@cobblr/platform-contract/display-identity";
import { labelPhotoAsks, webFactOf } from "@cobblr/platform-contract/web-fact";
import { ConnectAiFillsMore, hasEmptyProductField, useProductFacts, WebFactSourceWords } from "@cobblr/platform-web";
import type { ScanMenuField } from "../lib/api";
import { scanInboxKeys } from "../lib/scan-inbox-keys";

/** A page of results is read in a few seconds; the card then shows what it
 *  said. */
const LOOKED_AFTER_MS = 8_000;

export function ProductFactLines({
  slug,
  item,
  fields,
  values,
  settled,
  onPhotograph,
}: {
  slug: string;
  item: { id: string; barcode_text?: string | null; suggested_metadata?: unknown };
  fields: readonly ScanMenuField[];
  values: Readonly<Record<string, unknown>>;
  /** The match is done: before that, an empty field is only not read yet. */
  settled: boolean;
  onPhotograph: () => void;
}) {
  const qc = useQueryClient();
  const { looking, connectAi } = useProductFacts({ item_id: item.id }, settled && hasEmptyProductField(fields, values));
  useEffect(() => {
    if (!looking) return;
    const t = setTimeout(() => void qc.invalidateQueries({ queryKey: scanInboxKeys.all(slug) }), LOOKED_AFTER_MS);
    return () => clearTimeout(t);
  }, [looking, qc, slug]);

  const stamps = fieldProvenanceOf(item.suggested_metadata as Record<string, unknown> | null);
  const found = fields.filter((f) => webFactOf(stamps[f.name]) && values[f.name] !== undefined && values[f.name] !== "");
  // A product's barcode covers every year it was made; only its label says
  // which one this is.
  const asks = settled && item.barcode_text ? labelPhotoAsks(fields, values) : [];
  return (
    <>
      {found.map((f) => (
        <p key={f.name} className="text-xs text-muted dark:text-slate-400 mt-1" data-testid="web-fact">
          {humanFieldLabel(f.name, f.label)}{" "}
          <span className="text-content dark:text-mortar-100">
            {String(values[f.name])}
            {f.unit && f.type === "number" ? ` ${f.unit}` : ""}
          </span>{" "}
          <WebFactSourceWords stamp={stamps[f.name]} unit={f.type === "number" ? f.unit : null} lead="from" />
        </p>
      ))}
      {asks.length > 0 && (
        <p className="text-xs mt-1">
          <button
            type="button"
            className="text-accent hover:underline text-left"
            data-testid="label-photo-ask"
            onClick={(e) => {
              e.stopPropagation();
              onPhotograph();
            }}
          >
            Photograph the front label for the {asks.map((f) => humanFieldLabel(f.name, f.label).toLowerCase()).join(" and ")}
          </button>
        </p>
      )}
      {connectAi && (
        <div className="mt-1">
          <ConnectAiFillsMore />
        </div>
      )}
    </>
  );
}
