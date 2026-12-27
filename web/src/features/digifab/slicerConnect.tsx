// "Print from your slicer" (#10068): the address to paste into a slicer's
// OctoPrint printer connection, a key made for it, the steps, and when the last
// upload came. On a printer's page (its own address) and on the farm page (one
// address that picks a printer).
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Code, errorSentence, useConfirm, useToast } from "@cobblr/platform-web";
import { copySaying } from "@cobblr/platform-web/copy-text";
import { Upload } from "lucide-react";
import { api } from "../../lib/api";
import type { EntityDetailPanelCtx } from "../../panels/types";

export const SLICER_SCOPE = "slicer:upload";

export const SLICER_STEPS: Array<{ slicer: string; steps: string[] }> = [
  {
    slicer: "OrcaSlicer",
    steps: [
      "Pick your printer preset, then press the Connection button beside it.",
      "Host Type: Octo/Klipper. Hostname, IP or URL: the address. API Key / Password: the key.",
      "Press Test, then OK.",
      "Slice, press Print at the top right, then Upload, or Upload and Print.",
    ],
  },
  {
    slicer: "PrusaSlicer",
    steps: [
      "Printer settings, General, Physical printer: add one.",
      "Host type: OctoPrint. Hostname: the address. API Key: the key.",
      "Press Test, then OK.",
      "Press the send-to-printer button and choose Upload, or Upload and Print.",
    ],
  },
  {
    slicer: "Bambu Studio forks",
    steps: ["In the printer's connection settings choose OctoPrint.", "Paste the address and the key, then press Test."],
  },
  {
    slicer: "Cura",
    steps: [
      "Marketplace: install OctoPrint Connection, then restart.",
      "Manage printers, Connect OctoPrint, Add. Put the address's host and path into the form.",
      "Paste the key and press Connect.",
    ],
  },
];

export const slicerAddress = (origin: string, slug: string, target: string) => `${origin}/api/v1/orgs/${slug}/modules/digifab/slicer-host/${target}`;

export function SlicerConnectPanel({ ctx }: { ctx: EntityDetailPanelCtx }) {
  return <SlicerConnect slug={ctx.slug} target={ctx.entityId} />;
}

export function SlicerConnect({ slug, target }: { slug: string; target: string }) {
  const qc = useQueryClient();
  const toast = useToast();
  const confirm = useConfirm();
  const [open, setOpen] = useState(false);
  const [key, setKey] = useState<string | null>(null);
  const setup = useQuery({ queryKey: ["slicer-setup", slug, target], queryFn: () => api.getSlicerSetup(slug, target) });
  const tokens = useQuery({ queryKey: ["api-tokens"], queryFn: () => api.listApiTokens(), enabled: open });
  // Each address has its own keys: a printer's key works for that printer only.
  const scope = `${SLICER_SCOPE}:${target}`;
  const farm = target === "farm";
  const keys = (tokens.data?.items ?? []).filter((t) => !t.revoked_at && t.scopes?.includes(scope) && t.org_slug === slug);
  const address = slicerAddress(window.location.origin, slug, target);

  const copy = (text: string, what: string) => void copySaying(toast, text, `${what} copied.`);

  const make = useMutation({
    mutationFn: () => api.mintApiToken({ name: farm ? "Slicer: farm address, any printer" : "Slicer: one printer", scopes: [scope], workspace: slug }),
    onSuccess: (r) => {
      setKey(r.token);
      void qc.invalidateQueries({ queryKey: ["api-tokens"] });
    },
    onError: (e) => toast.error(errorSentence(e, "Couldn't make a key.")),
  });
  const revoke = useMutation({
    mutationFn: (id: string) => api.revokeApiToken(id),
    onSuccess: () => {
      setKey(null);
      void qc.invalidateQueries({ queryKey: ["api-tokens"] });
      toast.success("Key revoked. A slicer using it can no longer send.");
    },
    onError: (e) => toast.error(errorSentence(e, "Couldn't revoke the key.")),
  });

  const last = setup.data?.last_upload;
  const code = "block w-full select-all break-all rounded-md border border-line dark:border-slate-700 bg-surface dark:bg-slate-900 px-2 py-1.5 text-xs";
  const button = "min-h-11 rounded-md border border-line dark:border-slate-700 px-3 py-1.5 text-sm";

  return (
    <section data-testid="slicer-connect" className="space-y-3 rounded-lg border border-line dark:border-slate-700 p-3">
      <button type="button" onClick={() => setOpen((v) => !v)} aria-expanded={open} className="flex min-h-11 w-full items-center gap-1.5 text-[10px] uppercase tracking-widest text-faint dark:text-slate-500">
        <Upload size={12} aria-hidden />
        Print from your slicer
      </button>
      {last && (
        <p className="text-xs text-muted dark:text-slate-400">
          Last upload: {last.name}, {new Date(last.at).toLocaleString()}
          {last.reason ? `. Not started: ${last.reason}` : ""}
        </p>
      )}
      {open && (
        <div className="space-y-3">
          <p className="text-xs text-muted dark:text-slate-400">
            {target === "farm"
              ? "One address for every printer. Upload and print picks a printer that fits and is free, and waits for you when it cannot tell."
              : "Send a sliced file straight to this printer. Upload and print starts it after the same checks as Start."}{" "}
            Everyone in this workspace can see files sent this way.
          </p>
          <div className="space-y-1">
            <div className="text-xs font-medium text-muted">Address</div>
            <Code className={code} data-testid="slicer-address">{address}</Code>
            <button type="button" className={button} onClick={() => copy(address, "Address")}>Copy address</button>
          </div>
          <div className="space-y-1">
            <div className="text-xs font-medium text-muted">API key</div>
            {key ? (
              <>
                <Code className={code} data-testid="slicer-key">{key}</Code>
                <button type="button" className={button} onClick={() => copy(key, "Key")}>Copy key</button>
                <p className="text-xs text-amber-700 dark:text-amber-400">Shown once. Paste it into the slicer now.</p>
              </>
            ) : (
              <button type="button" className={button} disabled={make.isPending} onClick={() => make.mutate()}>{farm ? "Make a key for the farm address" : "Make a key for this printer"}</button>
            )}
            <p className="text-xs text-faint">{farm ? "This key can start a print on any printer the farm address picks." : "This key works for this printer only."} It is yours and can do nothing else.</p>
            {keys.map((t) => (
              <div key={t.id} className="flex items-center justify-between gap-2 text-xs text-muted">
                <span>{t.token_prefix}…, made {new Date(t.created_at).toLocaleDateString()}, {t.last_used_at ? `last used ${new Date(t.last_used_at).toLocaleString()}` : "not used yet"}</span>
                <button
                  type="button"
                  className={button}
                  disabled={revoke.isPending}
                  onClick={async () => {
                    if (await confirm({ title: `Revoke the key ${t.token_prefix}…?`, message: "A slicer using it can no longer send.", confirmLabel: "Revoke", destructive: true })) revoke.mutate(t.id);
                  }}
                >
                  Revoke
                </button>
              </div>
            ))}
          </div>
          {SLICER_STEPS.map((s) => (
            <div key={s.slicer}>
              <div className="text-xs font-medium text-muted">{s.slicer}</div>
              <ol className="ml-4 list-decimal text-xs text-muted dark:text-slate-400">
                {s.steps.map((step) => <li key={step}>{step}</li>)}
              </ol>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
