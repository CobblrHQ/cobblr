// The one password step for everything that asks for the person's own proof
// (lib/confirm-password.ts). Mounted once, above every page. One right password
// covers the next ten minutes: the server hands back a session signed in now.
import { useEffect, useState } from "react";
import { errorSentence, Modal, PasswordInput } from "@cobblr/platform-web";
import { api } from "../lib/api";
import { useAuth } from "../auth/AuthContext";
import { subscribePasswordAsk, type PasswordAsk } from "../lib/confirm-password";

export function ConfirmPasswordHost() {
  const { user } = useAuth();
  const [ask, setAsk] = useState<PasswordAsk | null>(null);
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(
    () =>
      subscribePasswordAsk((a) => {
        setAsk(a);
        setPassword("");
        setError(null);
      }),
    [],
  );
  if (!ask) return null;
  return (
    <Modal open onClose={() => !busy && ask.settle(false)} title="Confirm it's you" size="sm">
      <form
        className="space-y-3"
        data-testid="confirm-password"
        onSubmit={async (e) => {
          e.preventDefault();
          // A dialog drawn inside another form's page must not send that form.
          e.stopPropagation();
          if (!password || busy) return;
          setBusy(true);
          setError(null);
          try {
            await api.confirmPassword(password);
            ask.settle(true);
          } catch (err) {
            setPassword("");
            setError((err as { code?: string }).code === "bad_current_password" ? "That password is not right." : errorSentence(err));
          } finally {
            setBusy(false);
          }
        }}
      >
        <p className="text-sm text-muted">Enter your password to go on. You won't be asked again for 10 minutes.</p>
        {/* Names the account, so a password manager or Face ID fills the right one. */}
        <input type="text" name="username" autoComplete="username" value={user?.email ?? ""} readOnly hidden aria-label="Your account" />
        <PasswordInput autoFocus name="password" autoComplete="current-password" aria-label="Your password" className="min-h-11 w-full rounded-lg border border-line bg-surface px-3 text-sm" value={password} onChange={(e) => setPassword(e.target.value)} />
        {error && <p role="alert" className="text-sm text-ember-700 dark:text-ember-300">{error}</p>}
        <button type="submit" disabled={!password || busy} className="min-h-11 rounded-lg bg-cobble-600 px-4 text-sm font-medium text-white disabled:opacity-50">
          {busy ? "Checking…" : "Continue"}
        </button>
      </form>
    </Modal>
  );
}
