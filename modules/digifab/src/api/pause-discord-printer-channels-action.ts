import { platform, type ActionHandler } from "@cobblr/platform-contract";

export function registerPauseDiscordPrinterChannelsAction(handler: ActionHandler): void {
  platform().actions.registerHandler("digifab.pause-discord-printer-channels", handler);
}
