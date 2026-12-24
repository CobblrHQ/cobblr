// The caller's own password, for an action that hands out a sign-in or an owner
// or admin role. The server asks when the sign-in is older than ten minutes
// (`password_needed`); this prompts and runs the same action again with it.
import { useState } from "react";
import { Modal, PasswordInput } from "@cobblr/platform-web";

export function useOwnProof() {
  const [again, setAgain] = useState<{ run: (password: string) => void; wrong: boolean } | null>(null);
  const [password, setPassword] = useState("");
  const close = () => {
    setAgain(null);
    setPassword("");
  };
  /** For an action's error: true when the password is being asked for. */
  const ask = (e: unknown, run: (password: string) => void): boolean => {
    const code = (e as { code?: string } | null)?.code;
    if (code !== "password_needed" && code !== "bad_current_password") return false;
    setAgain({ run, wrong: code === "bad_current_password" });
    setPassword("");
    return true;
  };
  const prompt = (
    <Modal open={!!again} onClose={close} title="Your password" size="sm">
      <form
        className="space-y-3"
        onSubmit={(e) => {
          e.preventDefault();
          if (!again || !password) return;
          close();
          again.run(password);
        }}
      >
        <p className="text-xs text-muted dark:text-mortar-200">
          {again?.wrong ? "That password is not right. " : ""}Give your password, or sign out and sign in again and do this within 10 minutes.
        </p>
        <PasswordInput autoComplete="current-password" aria-label="Your password" value={password} onChange={(e) => setPassword(e.target.value)} />
        <button type="submit" className="rounded bg-accent px-3 py-1.5 text-sm text-white disabled:opacity-50" disabled={!password}>
          Continue
        </button>
      </form>
    </Modal>
  );
  return { ask, prompt };
}
