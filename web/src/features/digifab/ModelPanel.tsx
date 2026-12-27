// A model's page: what its sliced files ask for against your filament stash
// ("You have it: Inland PETG Black, 947 g", "Short by 120 g"), and, for a model
// kept from a MakerWorld print, how often it was printed and with how much
// filament. Contributed onto a Models record through the panel seam.
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { errorSentence, useToast, type EntityDetailPanelCtx } from "@cobblr/platform-web";
import { Printer, ShoppingCart } from "lucide-react";
import { api } from "../../lib/api";
import { PrintThisDialog } from "./printThis";

/** The material and colour a model's first filament asks for, as Print this takes them (a hex colour is no name a person types). */
export function printDefaultsOf(needs: ReadonlyArray<{ material: string; color: string }>): { material: string; color: string } {
  const first = needs[0];
  return { material: first?.material || "PLA", color: first && !/^#?[0-9a-f]{6}([0-9a-f]{2})?$/i.test(first.color.trim()) ? first.color.trim() : "" };
}

export function modelNeedLine(n: { material: string; color: string; grams: number; status: "have" | "short" | "none"; type: { name: string; grams_left: number } | null; short_by: number }): string {
  const what = `${Math.round(n.grams)} g ${[n.color, n.material].filter(Boolean).join(" ") || "filament"}`;
  if (n.status === "have" && n.type) return `${what}: you have it, ${n.type.name}, ${Math.round(n.type.grams_left)} g`;
  if (n.status === "short" && n.type) return `${what}: short by ${Math.round(n.short_by)} g (${n.type.name}, ${Math.round(n.type.grams_left)} g left)`;
  return `${what}: not in your stash`;
}

export function ModelPanel({ ctx }: { ctx: EntityDetailPanelCtx }) {
  const needs = useQuery({ queryKey: ["digifab-model-needs", ctx.slug, ctx.entityId], queryFn: () => api.getDigifabModelNeeds(ctx.slug, ctx.entityId) });
  const prints = useQuery({ queryKey: ["digifab-model-prints", ctx.slug, ctx.entityId], queryFn: () => api.getDigifabModelPrints(ctx.slug, ctx.entityId) });
  const rows = needs.data?.needs ?? [];
  const files = needs.data?.files ?? [];
  const toast = useToast();
  const qc = useQueryClient();
  const [printing, setPrinting] = useState(false);
  const [fileId, setFileId] = useState<string>("");
  const chosen = files.find((f) => f.file_id === fileId) ?? files[0];
  const missing = rows.filter((n) => n.status !== "have").length;
  const shop = useMutation({
    mutationFn: () => api.addDigifabModelShopping(ctx.slug, ctx.entityId),
    onSuccess: (r) => {
      toast.success(r.added.length ? `Put ${r.added.map((l) => `${l.title} (${l.qty})`).join(", ")} on your shopping list.` : "Your stash covers everything this model needs.");
      void qc.invalidateQueries({ queryKey: ["digifab-model-needs", ctx.slug, ctx.entityId] });
    },
    onError: (err) => toast.error(errorSentence(err)),
  });
  const done = prints.data?.prints.filter((p) => p.status === 2) ?? [];
  if (!rows.length && !files.length && !prints.data?.design_id) return null;
  return (
    <section className="space-y-2 text-sm" data-testid="model-panel">
      {rows.length > 0 && (
        <div>
          <h3 className="text-[10px] uppercase tracking-widest text-accent">What it needs</h3>
          <ul className="mt-1 space-y-0.5">
            {rows.map((n) => (
              <li key={n.slot} className={n.status === "have" ? "text-moss-600 dark:text-moss-400" : "text-amber-600 dark:text-amber-400"}>{modelNeedLine(n)}</li>
            ))}
          </ul>
          {!needs.data?.has_stash && <p className="text-xs text-faint mt-1">Keep your spools in Filament and this says what you already have.</p>}
          {missing > 0 && (
            <button type="button" onClick={() => shop.mutate()} disabled={shop.isPending} className="mt-1.5 inline-flex items-center gap-1.5 rounded border border-line dark:border-slate-700 hover:border-accent px-2.5 py-1 text-xs disabled:opacity-50">
              <ShoppingCart size={12} /> {shop.isPending ? "Adding…" : "Add missing filament to the shopping list"}
            </button>
          )}
        </div>
      )}
      {chosen && (
        <div className="flex flex-wrap items-center gap-2" data-testid="model-print">
          {files.length > 1 && (
            <select value={chosen.file_id} onChange={(e) => setFileId(e.target.value)} aria-label="Which file to print" className="rounded border border-line dark:border-slate-700 bg-surface dark:bg-slate-900 px-2 py-1 text-xs">
              {files.map((f) => (
                <option key={f.file_id} value={f.file_id}>
                  {f.filename}
                </option>
              ))}
            </select>
          )}
          <button type="button" onClick={() => setPrinting(true)} className="inline-flex items-center gap-1.5 rounded border border-line dark:border-slate-700 hover:border-accent px-3 py-1.5 text-sm">
            <Printer size={14} /> Print
          </button>
          {printing && <PrintThisDialog fileId={chosen.file_id} what={chosen.filename} {...(() => { const d = printDefaultsOf(rows); return { initialMaterial: d.material, initialColor: d.color }; })()} onClose={() => setPrinting(false)} />}
        </div>
      )}
      {prints.data?.design_id && (
        <div>
          <h3 className="text-[10px] uppercase tracking-widest text-accent">Printed</h3>
          <p className="text-xs text-muted">
            {done.length} {done.length === 1 ? "time" : "times"}
            {prints.data.total_grams > 0 ? `, ${Math.round(prints.data.total_grams)} g of filament` : ""}
            {done.length ? `, on ${[...new Set(done.map((p) => p.printer).filter(Boolean))].join(", ")}` : ""}
          </p>
        </div>
      )}
    </section>
  );
}
