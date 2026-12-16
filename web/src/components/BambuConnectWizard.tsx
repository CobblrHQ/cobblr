// Bambu cloud-login connect wizard — embeddable (no Modal wrapper; the parent
// provides the container). Modeled on the Home Assistant Bambu integration:
// start with a cloud login, then we discover EVERY printer on the account (each
// one's LAN access code rides along server-side). A connection = the whole
// account; on success we hand the caller the created connection + the discovered
// printers so it can link the right one (e.g. the New-3D-printer modal pre-fills
// + links). The Bambu token never reaches the browser.
import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Printer } from "lucide-react";
import { BambuPrinterPicker } from "./BambuPrinterPicker";
import { useToast, SecretInput } from "@cobblr/platform-web";
import { useActiveOrg } from "../auth/ActiveOrgContext";
import { api, type BambuDiscoveredDevice, type BambuSignedInDevice, type DigifabConnection, type BambuLoginResponse } from "../lib/api";
import { UnlinkedPrinterActions } from "../features/digifab/UnlinkedPrinters";
import { errorSentence } from "@cobblr/platform-web";

const REGIONS = ["North America", "Europe", "Asia Pacific", "China", "Other"];

export function BambuConnectWizard({
  onConnected,
  onCancel,
  signInAgain,
}: {
  onConnected: (connection: DigifabConnection, devices: BambuDiscoveredDevice[]) => void;
  onCancel: () => void;
  /** Sign in again on this existing connection: same steps, but the new token
   *  replaces the stored one and nothing new is made. */
  signInAgain?: { connectionId: string; /** The account the connection holds: filled in and fixed, since only that account is accepted. */ accountEmail?: string };
}) {
  const { activeSlug } = useActiveOrg();
  const toast = useToast();
  const qc = useQueryClient();
  const [step, setStep] = useState<"login" | "code" | "review" | "signed-in">("login");
  const [signedIn, setSignedIn] = useState<{ connection: DigifabConnection; devices: BambuSignedInDevice[] } | null>(null);
  const [region, setRegion] = useState("North America");
  const fixedEmail = signInAgain?.accountEmail?.trim() ?? "";
  const [email, setEmail] = useState(fixedEmail);
  const [password, setPassword] = useState("");
  const [session, setSession] = useState("");
  const [codeKind, setCodeKind] = useState<"need_email_code" | "need_tfa">("need_email_code");
  const [code, setCode] = useState("");
  const [devices, setDevices] = useState<BambuDiscoveredDevice[]>([]);
  const [label, setLabel] = useState("");

  const field = "w-full px-2 py-1.5 text-sm border border-line dark:border-slate-600 rounded bg-surface dark:bg-slate-900";
  const lbl = "block text-[10px] uppercase tracking-widest text-faint dark:text-slate-500 mb-1";
  const err = (e: unknown) => toast.error(errorSentence(e));
  const again = useMutation({
    mutationFn: (sessionId: string) => api.bambuSignInAgain(activeSlug, { session: sessionId, connection_id: signInAgain!.connectionId }),
    onSuccess: (r) => {
      void qc.invalidateQueries({ queryKey: ["digifab-connections", activeSlug] });
      void qc.invalidateQueries({ queryKey: ["digifab-fleet", activeSlug] });
      setSignedIn({ connection: r.connection, devices: r.devices ?? [] });
      setStep("signed-in");
    },
    onError: err,
  });
  const arrive = (r: Extract<BambuLoginResponse, { status: "ready" }>) => {
    if (signInAgain) { again.mutate(r.session); return; }
    setDevices(r.devices); setStep("review");
  };

  const login = useMutation({
    mutationFn: () => api.bambuLogin(activeSlug, { region, email: email.trim(), password }),
    onSuccess: (r) => { setSession(r.session); if (r.status === "ready") arrive(r); else { setCodeKind(r.status); setStep("code"); } },
    onError: err,
  });
  const submitCode = useMutation({
    mutationFn: () => api.bambuCode(activeSlug, { session, code: code.trim() }),
    onSuccess: (r) => { if (r.status === "ready") arrive(r); },
    onError: err,
  });
  const connect = useMutation({
    mutationFn: () => api.bambuCreate(activeSlug, { session, mode: "cloud", label: label.trim() || undefined }),
    onSuccess: (r) => { toast.success("Bambu account connected"); onConnected(r.connection, r.devices); },
    onError: err,
  });

  return (
    <div className="space-y-3">
      <div className="flex items-center gap-2 text-xs text-muted">
        <Printer size={14} className="text-accent" />
        {signInAgain
          ? <span>Sign in again with the <strong>same Bambu account</strong>. This connection, its printers and their history stay as they are.</span>
          : <span>Sign in with your <strong>Bambu account</strong>  - we'll find every printer on it automatically.</span>}
      </div>

      {step === "login" && (
        <form onSubmit={(e) => { e.preventDefault(); login.mutate(); }} className="space-y-3">
          <label className="block">
            <span className={lbl}>Region</span>
            <select value={region} onChange={(e) => setRegion(e.target.value)} className={field}>
              {REGIONS.map((r) => <option key={r} value={r}>{r}</option>)}
            </select>
          </label>
          <label className="block">
            <span className={lbl}>Bambu account email</span>
            {fixedEmail
              ? <input value={fixedEmail} readOnly aria-readonly className={field + " opacity-80"} />
              : <input value={email} onChange={(e) => setEmail(e.target.value)} placeholder="you@example.com" className={field} autoFocus />}
          </label>
          <label className="block">
            <span className={lbl}>Password</span>
            <SecretInput secret what="password" value={password} onChange={(e) => setPassword(e.target.value)} className={field} />
          </label>
          <p className="text-[11px] text-faint">Used once to get a token, then discarded. The token is stored encrypted and never reaches this browser.</p>
          <div className="flex justify-end gap-2 pt-1">
            <button type="button" onClick={onCancel} className="px-3 py-1.5 text-sm rounded text-content hover:bg-subtle dark:hover:bg-slate-800">Cancel</button>
            <button type="submit" disabled={login.isPending || again.isPending || !email.trim() || !password} className="px-3 py-1.5 text-sm rounded bg-cobble-600 hover:bg-cobble-700 disabled:opacity-50 text-white">
              {login.isPending || again.isPending ? "Signing in…" : "Sign in"}
            </button>
          </div>
        </form>
      )}

      {step === "signed-in" && signedIn && (
        <div className="space-y-3">
          <p className="text-sm text-content dark:text-mortar-100">{signedInSentence(signedIn.devices)}</p>
          <ul className="space-y-2">
            {signedIn.devices.filter((d) => !d.linked).map((d) => (
              <li key={d.dev_id} className="space-y-1.5 rounded border border-line dark:border-slate-700 p-2">
                <div className="text-sm font-medium text-content dark:text-mortar-100">{d.name}{d.model ? ` · ${d.model}` : ""}{d.is_new ? " (new)" : ""}</div>
                <UnlinkedPrinterActions slug={activeSlug} connectionId={signedIn.connection.id} printer={{ id: d.dev_id, name: d.name, model: d.model }} onLinked={() => setSignedIn((cur) => cur && { ...cur, devices: cur.devices.map((x) => x.dev_id === d.dev_id ? { ...x, linked: true } : x) })} />
              </li>
            ))}
          </ul>
          <div className="flex justify-end pt-1">
            <button type="button" onClick={() => onConnected(signedIn.connection, [])} className="px-3 py-1.5 text-sm rounded bg-cobble-600 hover:bg-cobble-700 text-white">Done</button>
          </div>
        </div>
      )}

      {step === "code" && (
        <form onSubmit={(e) => { e.preventDefault(); submitCode.mutate(); }} className="space-y-3">
          <p className="text-sm text-content">
            {codeKind === "need_email_code" ? "Bambu emailed you a verification code. Enter it below." : "Enter your two-factor authentication code."}
          </p>
          <label className="block">
            <span className={lbl}>Code</span>
            <input value={code} onChange={(e) => setCode(e.target.value)} placeholder="123456" className={field} autoFocus />
          </label>
          <div className="flex justify-end gap-2 pt-1">
            <button type="button" onClick={() => setStep("login")} className="px-3 py-1.5 text-sm rounded text-content hover:bg-subtle dark:hover:bg-slate-800">Back</button>
            <button type="submit" disabled={submitCode.isPending || again.isPending || !code.trim()} className="px-3 py-1.5 text-sm rounded bg-cobble-600 hover:bg-cobble-700 disabled:opacity-50 text-white">
              {submitCode.isPending || again.isPending ? "Verifying…" : "Verify"}
            </button>
          </div>
        </form>
      )}

      {step === "review" && (
        <form onSubmit={(e) => { e.preventDefault(); connect.mutate(); }} className="space-y-3">
          <div>
            <span className={lbl}>Printers on this account</span>
            {devices.length === 0 ? (
              <p className="text-sm text-muted">No printers found on this account.</p>
            ) : (
              <BambuPrinterPicker devices={devices} />
            )}
          </div>
          <p className="text-[11px] text-faint">Cloud mode gives live status & temps. Remote start/pause isn't possible over the cloud - Bambu blocks third-party control there; it requires a LAN connection with Developer Mode.</p>
          <label className="block">
            <span className={lbl}>Label (optional)</span>
            <input value={label} onChange={(e) => setLabel(e.target.value)} placeholder={`Bambu (${email || "account"})`} className={field} />
          </label>
          <div className="flex justify-end gap-2 pt-1">
            <button type="button" onClick={() => setStep("login")} className="px-3 py-1.5 text-sm rounded text-content hover:bg-subtle dark:hover:bg-slate-800">Back</button>
            <button type="submit" disabled={connect.isPending} className="px-3 py-1.5 text-sm rounded bg-cobble-600 hover:bg-cobble-700 disabled:opacity-50 text-white">
              {connect.isPending ? "Connecting…" : "Connect account"}
            </button>
          </div>
        </form>
      )}
    </div>
  );
}

/** "Signed in. 4 printers on this account: P1P 1 and P1P 2 are new." */
export function signedInSentence(devices: BambuSignedInDevice[]): string {
  const count = `${devices.length} printer${devices.length === 1 ? "" : "s"} on this account`;
  const fresh = devices.filter((d) => d.is_new).map((d) => d.name);
  const unlinked = devices.filter((d) => !d.linked).length;
  const list = fresh.length > 1 ? `${fresh.slice(0, -1).join(", ")} and ${fresh[fresh.length - 1]}` : fresh[0] ?? "";
  const news = fresh.length ? `: ${list} ${fresh.length === 1 ? "is" : "are"} new` : "";
  const rest = unlinked ? ` ${unlinked} ${unlinked === 1 ? "is" : "are"} linked to no printer record.` : "";
  return `Signed in. ${count}${news}.${rest}`;
}
