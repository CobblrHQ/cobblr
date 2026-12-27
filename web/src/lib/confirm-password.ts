// "Your password, please", asked wherever a request turns out to need it. The
// request client (api/client.ts) waits here when the server answers
// `password_needed`, and sends the same request again on a yes, so no screen
// has a password step of its own to forget. The dialog is ConfirmPasswordHost.
type Ask = { settle: (confirmed: boolean) => void };

let open: { answer: Promise<boolean>; ask: Ask } | null = null;
const listeners = new Set<(ask: Ask | null) => void>();
const tell = () => listeners.forEach((l) => l(open?.ask ?? null));

/** True once they confirmed. Several requests refused together ask once. With
 *  nothing on the page to ask with, false, and the refusal stands. */
export function askForPassword(): Promise<boolean> {
  if (listeners.size === 0) return Promise.resolve(false);
  if (!open) {
    let settle!: (confirmed: boolean) => void;
    const answer = new Promise<boolean>((done) => {
      settle = (confirmed) => {
        open = null;
        tell();
        done(confirmed);
      };
    });
    open = { answer, ask: { settle } };
    tell();
  }
  return open.answer;
}

export function subscribePasswordAsk(listener: (ask: Ask | null) => void): () => void {
  listeners.add(listener);
  listener(open?.ask ?? null);
  return () => {
    listeners.delete(listener);
  };
}

export type PasswordAsk = Ask;
