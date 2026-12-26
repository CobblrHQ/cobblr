import { platform } from "@cobblr/platform-contract";

export function registerProposeDiscordPrinterChannelsAction(): void {
  platform().actions.registerHandler("digifab.propose-discord-printer-channels", (ctx) => platform().actions.invoke("platform:request-setting-change", {
    ...ctx, args: { settings: ["registered-change"], words: ctx.args?.words, proposal: { ...ctx.args, provider: "digifab.printer-channels" } },
  }));
}
