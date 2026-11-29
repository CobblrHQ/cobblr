// A dismissible nudge shown in the app shell while the signed-in user's email
// is unverified. Non-blocking (verification doesn't gate anything) — just a
// gentle prompt with a one-click resend. email_verified is undefined on
// sessions that predate the field, so we only nag when it's explicitly false.

import { errorSentence } from "@cobblr/platform-web";
import { useState } from "react";
import { MailWarning, X } from "lucide-react";
import { useAuth } from "../auth/AuthContext";
import { api } from "../lib/api";
import { useToast } from "@cobblr/platform-web";
import { getShareViewToken } from "../lib/share-view";
import { asksToVerifyEmail } from "../lib/email-verify";

export function EmailVerifyBanner({ variant = "bar" }: { variant?: "bar" | "sidebar" } = {}) {
  const { user } = useAuth();
  // Dismissal PERSISTS (per user) — the banner used to come back on every page
  // load forever, permanently taxing the top 40px of every screen (redesign
  // A4). One dismissal = you've seen it; the account menu still shows the
  // unverified state and Resend.
  const dismissKey = user ? `cobblr.verifyBanner.dismissed:${user.id}` : "";
  const [dismissed, setDismissed] = useState<boolean>(() => {
    try { return !!dismissKey && localStorage.getItem(dismissKey) === "1"; } catch { return false; }
  });
  const dismiss = () => {
    setDismissed(true);
    try { localStorage.setItem(dismissKey, "1"); } catch { /* ignore */ }
  };
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState(false);

  // A View as through a share borrows someone else's eyes, not their account.
  if (!user || !asksToVerifyEmail(user) || dismissed || getShareViewToken()) return null;

  async function resend() {
    setBusy(true);
    try {
      await api.resendVerification();
      setSent(true);
    } catch (e) {
      // Pressed, so it answers: a resend that did not go out says why.
      toast.error(`The verification email did not go out. ${errorSentence(e, "")}`.trim());
    } finally {
      setBusy(false);
    }
  }

  // Sidebar-card variant (full-sidebar mode): a compact notice docked above
  // the action cluster — one consistent home instead of a thin bar of varying
  // width on top of some pages. Same dismissal + resend.
  if (variant === "sidebar") {
    return (
      <div className="mx-2 mb-1.5 rounded-lg border border-cobble-200 dark:border-cobble-900/40 bg-cobble-50 dark:bg-cobble-900/20 px-2.5 py-2 text-[11px] text-content dark:text-mortar-200">
        <div className="flex items-start gap-1.5">
          <MailWarning size={12} className="shrink-0 mt-0.5 text-accent" />
          <span className="flex-1 min-w-0">
            {sent ? "Verification email sent. Check your inbox." : "Verify your email to secure your account."}
          </span>
          <button type="button" onClick={dismiss} className="shrink-0 text-faint hover:text-content dark:hover:text-mortar-200 transition" title="Dismiss" aria-label="Dismiss">
            <X size={12} />
          </button>
        </div>
        {!sent && (
          <button
            type="button"
            onClick={() => void resend()}
            disabled={busy}
            className="mt-1 ml-[18px] font-medium text-accent underline hover:no-underline disabled:opacity-50"
          >
            {busy ? "Sending…" : "Resend link"}
          </button>
        )}
      </div>
    );
  }

  return (
    <div className="bg-cobble-50 dark:bg-cobble-900/20 border-b border-cobble-200 dark:border-cobble-900/40">
      {/* The close stays on the words' row: wrapped in with them, a phone's
          44 px box took a row of its own under them (#9174). */}
      <div className="max-w-6xl mx-auto px-5 py-2 flex items-center gap-2 text-xs text-content dark:text-mortar-200">
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-3">
          <span className="flex min-w-0 flex-1 basis-48 items-start gap-2">
            <MailWarning size={14} className="mt-1 shrink-0 text-accent" />
            <span className="min-w-0">
              {sent ? (
                "Verification email sent. Check your inbox (and spam)."
              ) : (
                <>
                  Verify your email <strong className="break-all">{user.email}</strong> to secure your
                  account.
                </>
              )}
            </span>
          </span>
          {!sent && (
            <button
              type="button"
              onClick={() => void resend()}
              disabled={busy}
              className="shrink-0 font-medium text-accent underline hover:no-underline disabled:opacity-50"
            >
              {busy ? "Sending…" : "Resend"}
            </button>
          )}
        </div>
        <button
          type="button"
          onClick={dismiss}
          className="shrink-0 text-faint hover:text-content dark:hover:text-mortar-200 transition"
          title="Dismiss"
          aria-label="Dismiss"
        >
          <X size={13} />
        </button>
      </div>
    </div>
  );
}
