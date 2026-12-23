---
type: feature
scope: digifab
date: 2026-12-17
docs_target: docs/user-guide/digifab.md#3.19 Digital Fabrication (`digifab`, stock)
docs_published: 2026-12-23
---

Print updates can make a Discord channel for each printer, and Setup links a Discord server and shows which of its channels Cobblr manages.

## docs

In Integrations, **Discord servers**, an owner or admin chooses **Add the bot to a server** and approves the Cobblr bot on Discord's own screen. It asks only for View Channels, Manage Channels, Send Messages, Attach Files and Embed Links. The server's categories and channels then show in Setup, marked **Made by Cobblr**, **Handed over** or **Not managed**. A channel made by hand in Discord is shown and can be chosen as a destination; Cobblr renames, moves or archives it only after you choose **Hand to Cobblr**. Cobblr never deletes a channel: **Archive** moves it to an "Archived" category and stops posting there.

In Print updates, **Use a channel in a linked server** sends updates to one channel you pick from the server's list, including one made by hand. **Add a channel per printer** takes a linked server, a category such as "Printers" and a name pattern such as `{{printer}}`. A rule that uses it gives every printer it covers its own channel. A new printer gets its channel when it joins the farm and its first update lands there with nothing set up in Discord; a renamed printer's channel is renamed; a removed printer's channel is archived. If a rule would pass Discord's limits (500 channels in a server, 50 in a category) nothing is made and the rule says so.
