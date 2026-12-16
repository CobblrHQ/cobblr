// Sign in to Bambu again (digifab:sign-in-to-bambu-again): the handler its manifest entry names. Wired in ./index.ts.
// The password and the emailed code are typed in the app, never to the assistant,
// so this answers with the link to the page that opens Sign in again for the
// connection (POST /bambu/sign-in-again is the route behind that page).
import { platform } from "@cobblr/platform-contract";

export function bambuSignInPath(connectionId: string): string {
  return `/configuration/digifab?bambu_sign_in=${encodeURIComponent(connectionId)}`;
}

export function registerSignInToBambuAgainAction(): void {
  platform().actions.registerHandler("digifab.sign-in-to-bambu-again", async (ctx) => {
    const want = typeof ctx.args?.connection === "string" ? ctx.args.connection.trim() : "";
    const conns = (await platform().devices.connections().list(ctx.orgId)).filter((c) => c.type === "bambu");
    if (!conns.length) return { ok: false, error: "This workspace has no Bambu connection to sign in to again." };
    const named = conns.find((c) => c.id === want) ?? conns.find((c) => c.label.toLowerCase() === want.toLowerCase());
    if (!named) return { ok: false, error: `Say which Bambu connection: ${conns.map((c) => c.label).join(", ")}.` };
    const path = bambuSignInPath(named.id);
    return {
      ok: true,
      summary: `Open ${path} to sign in to ${named.label} again. Type the Bambu password and emailed code there; they never go through the assistant.`,
      data: { connection: named.id, path },
    };
  });
}
