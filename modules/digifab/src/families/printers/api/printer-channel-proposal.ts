import { DISCORD_SERVER_ACTIONS, DISCORD_SERVER_CONNECTOR, discordChannelName, type ResolveCategoryResult, type DiscordChannelFailure, type CheckCategoryResult } from "@cobblr/platform-contract/discord-server-channels";
import { recordAddress } from "@cobblr/platform-contract/record-address";
import { randomUUID } from "node:crypto";
import { registerProposeDiscordPrinterChannelsAction } from "../../../api/propose-discord-printer-channels-action.js";
import { registerPauseDiscordPrinterChannelsAction } from "../../../api/pause-discord-printer-channels-action.js";
import { platform, type ActionInvokeContext } from "@cobblr/platform-contract";
import { registerSettingChangeProvider, type SettingArgs } from "@cobblr/platform-contract/assistant-settings";
import type { Kysely } from "kysely";
import type { DigifabDB } from "../../../db.js";
import { scopeMatches, printerTraits } from "../print-rule-scope.js";
import { asTemplate, ensureChannels, isUpdatingPrinter, ownerKeyFor, printerName, type TemplateDestination } from "../discord-template.js";

const PROVIDER = "digifab.printer-channels";
const jb = (value: unknown): never => JSON.stringify(value) as never;
interface Printer { key: string; name: string; channel: string; ruleId: string }
interface Proposal extends SettingArgs {
  id: string; server_id: string; category_id: string; server: string; category: string;
  printers: Printer[]; initialKeys: string[]; future: boolean; photo: boolean;
  events: { started?: boolean; progress?: boolean; completed?: boolean; failed?: boolean };
  cadence: Array<{ type: "percent" | "minutes" | "layers"; every: number }>;
  cap_minutes: number | null; message: { title?: string; body?: string; photo?: boolean };
}

export async function preparePrinterChannels(orgId: string, args: SettingArgs) {
  const db = await platform().tenants.getDb(orgId) as Kysely<DigifabDB>;
  const server = String(args.server ?? "").trim();
  const category = String(args.category ?? "").trim();
  const target = await platform().integrations.invokeConnector(DISCORD_SERVER_CONNECTOR, { orgId, rowId: "", credentials: {}, args: { server, category } }, DISCORD_SERVER_ACTIONS.resolveCategory) as ResolveCategoryResult | DiscordChannelFailure;
  const refuse = (message: string) => ({ ok: false as const, code: "proposal_invalid", message });
  if (!target.ok) return refuse(target.message ?? "Choose a linked Discord server and category.");
  const links = await db.selectFrom("digifab_device_links").select(["connection_id", "remote_device_id", "machine_label", "remote_device_name"]).execute();
  const all: Printer[] = [];
  for (const link of links) {
    if (await isUpdatingPrinter(orgId, link.connection_id)) all.push({ key: `${link.connection_id}:${link.remote_device_id}`, name: printerName(link), channel: discordChannelName(printerName(link)), ruleId: randomUUID() });
  }
  const names = args.printers == null || args.printers === "all" ? null : Array.isArray(args.printers) ? args.printers.map(String) : String(args.printers).split(",").map((s) => s.trim());
  if (names?.some((name) => all.filter((p) => p.key === name || p.name.toLowerCase() === name.toLowerCase()).length !== 1)) return refuse("Each printer must name exactly one linked printer. Use connection:device when names repeat.");
  const printers = names ? all.filter((p) => names.some((n) => p.key === n || p.name.toLowerCase() === n.toLowerCase())) : all;
  if (!printers.length) return refuse("There are no linked printers in that selection.");
  const every = Number(args.every ?? 10);
  const unit = args.unit ?? "percent";
  if (!Number.isFinite(every) || every <= 0 || every > 100000 || !["percent", "minutes", "layers"].includes(String(unit))) return refuse("Choose a positive cadence in percent, minutes or layers.");
  const source = typeof args.copy_rule === "string" && args.copy_rule ? await db.selectFrom("digifab_print_rules").selectAll().where("id", "=", args.copy_rule).executeTakeFirst() : null;
  if (args.copy_rule && !source) return refuse("The rule to copy is no longer here.");
  const p: Proposal = {
    id: randomUUID(), server_id: target.server_id, category_id: target.category_id, server: target.server, category: target.category,
    printers, initialKeys: all.map((printer) => printer.key), future: args.future === true, photo: args.photo !== false,
    events: source?.events ?? { started: true, progress: true, completed: true, failed: true },
    cadence: source?.cadence ?? [{ type: unit as "percent" | "minutes" | "layers", every }], cap_minutes: source?.cap_minutes ?? null, message: source?.message ?? { photo: args.photo !== false },
  };
  if (source) p.photo = source.message?.photo !== false;
  const taken = new Set<string>(target.names ?? []);
  for (const printer of printers) { const previous = target.subjects?.find((s) => s.key === printer.key); if (previous) { printer.channel = previous.name; continue; } const base = printer.channel; let n = 2; while (taken.has(printer.channel)) printer.channel = `${base.slice(0, 96)}-${n++}`; taken.add(printer.channel); }
  const events = Object.entries(p.events).filter(([, on]) => on).map(([name]) => name === "completed" ? "finished" : name).join(", ");
  const summary = `In ${p.server} / ${p.category}:\n${printers.map((printer) => `${printer.name} → #${printer.channel}`).join("\n")}\nPost ${events}; ${p.cadence.map((c) => `every ${c.every} ${c.type}`).join(" or ") || "lifecycle only"}${p.cap_minutes ? `; at most once per ${p.cap_minutes} minutes` : ""}. ${p.message.title ? `Title: ${p.message.title}. ` : ""}${p.message.body ? `Message: ${p.message.body}. ` : ""}Pictures ${p.photo ? "on where a camera is available" : "off"}. Printers linked later ${p.future ? "get channels too" : "are not included"}. Undo switches these rules off; channels and their history stay. Nothing reaches Discord before approval.`;
  return { ok: true as const, subject: `${PROVIDER}:${p.server_id}:${p.category_id}:${printers.map((printer) => printer.key).sort().join(",")}`, args: { ...p, summary } };
}

export async function applyPrinterChannels(orgId: string, userId: string, args: SettingArgs) {
  const p = args as Proposal;
  return platform().exclusive.serial(`printer-channels:${orgId}:${p.server_id}`, async () => {
    const db = await platform().tenants.getDb(orgId) as Kysely<DigifabDB>;
    const workspace = await platform().orgs.get(orgId);
    if (!workspace) return { ok: false as const, message: "That workspace is no longer here." };
    const saved = await db.selectFrom("digifab_channels").select("enabled").where("id", "=", p.id).executeTakeFirst();
    if (saved?.enabled === false) return { ok: true as const, summary: "Updates switched off. Channels and history stay." };
    const template: TemplateDestination = { server_id: p.server_id, category_id: p.category_id, pattern: "{{printer}}", owner_key: ownerKeyFor(p.id), per: "printer" };
    const credentials_enc = await platform().integrations.encryptCredentials(orgId, { ...template });
    await db.insertInto("digifab_channels").values({ id: p.id, label: `${p.server} / ${p.category}`, kind: "discord_template", credentials_enc }).onConflict((oc) => oc.column("id").doNothing()).execute();
    const lines: string[] = [];
    for (const printer of p.printers) {
      const [connection, ...serial] = printer.key.split(":");
      const there = await db.selectFrom("digifab_device_links").select("remote_device_id").where("connection_id", "=", connection!).where("remote_device_id", "=", serial.join(":")).executeTakeFirst();
      if (!there || !await isUpdatingPrinter(orgId, connection!)) { lines.push(`${printer.name}: no longer linked; skipped.`); continue; }
      const rules = await db.selectFrom("digifab_print_rules as r").innerJoin("digifab_channels as c", "c.id", "r.channel_id").select(["r.id", "r.scope_type", "r.scope_value", "c.credentials_enc"]).where("r.enabled", "=", true).where("c.enabled", "=", true).where("c.kind", "=", "discord_template").execute();
      let destination = template;
      let existing = false;
      let traits: Awaited<ReturnType<typeof printerTraits>> | undefined;
      for (const rule of [...rules].sort((a, b) => Number(b.scope_type === "printer") - Number(a.scope_type === "printer"))) {
        if (rule.scope_type === "tag" || rule.scope_type === "family") traits ??= await printerTraits(db, connection!, serial.join(":"));
        if (!scopeMatches(rule.scope_type, rule.scope_value, printer.key, traits ?? { tags: [], family: [] })) continue;
        const t = asTemplate(await platform().integrations.decryptCredentials(orgId, rule.credentials_enc));
        if (t?.server_id === p.server_id && (t.per === "printer" || rule.scope_type === "printer")) { destination = t; existing = true; break; }
      }
      if (!existing) await db.insertInto("digifab_print_rules").values({ id: printer.ruleId, label: `Updates for ${printer.name}`, scope_type: "printer", scope_value: printer.key, channel_id: p.id, events: jb(p.events), cadence: jb(p.cadence), cap_minutes: p.cap_minutes, message: jb(p.message), pre_actions: jb([]), post_actions: jb([]), enabled: true }).onConflict((oc) => oc.column("id").doNothing()).execute();
      try {
        if (destination.per === "channel") {
          const checked = await platform().integrations.invokeConnector(DISCORD_SERVER_CONNECTOR, { orgId, rowId: "", credentials: {}, args: { server_id: destination.server_id, channel_id: destination.channel_id } }, DISCORD_SERVER_ACTIONS.checkCategory) as CheckCategoryResult;
          lines.push(checked.ok ? `${printer.name}: kept #${checked.category} (existing rule).` : `${printer.name}: existing channel unavailable: ${checked.message}`);
          continue;
        }
        const result = await ensureChannels(orgId, destination, [{ key: printer.key, name: printer.channel }]);
        lines.push(result.ok ? `${printer.name}: ${result.created ? "made" : "kept"} #${result.channels[printer.key]?.name}.` : `${printer.name}: not made: ${result.message}`);
      } catch (error) { lines.push(`${printer.name}: not made: ${error instanceof Error ? error.message : "Discord did not answer"}`); }
    }
    const futureRules = p.future ? await db.selectFrom("digifab_print_rules as r").innerJoin("digifab_channels as c", "c.id", "r.channel_id")
      .select(["c.credentials_enc", "r.scope_value"]).where("r.scope_type", "=", "all").where("r.enabled", "=", true).where("c.enabled", "=", true).where("c.kind", "=", "discord_template").execute() : [];
    let laterAlreadyCovered = false;
    for (const rule of futureRules) {
      if (!scopeMatches("all", rule.scope_value, `future:${p.id}`, { tags: [], family: [] })) continue;
      const destination = asTemplate(await platform().integrations.decryptCredentials(orgId, rule.credentials_enc));
      if (destination?.per === "printer" && destination.server_id === p.server_id) { laterAlreadyCovered = true; break; }
    }
    if (p.future && !laterAlreadyCovered) await db.insertInto("digifab_print_rules").values({ id: p.id, label: `Later printers in ${p.category}`, scope_type: "all", scope_value: `except:${JSON.stringify(p.initialKeys)}`, channel_id: p.id, events: jb(p.events), cadence: jb(p.cadence), cap_minutes: p.cap_minutes, message: jb(p.message), pre_actions: jb([]), post_actions: jb([]), enabled: true }).onConflict((oc) => oc.column("id").doNothing()).execute();
    if (p.future && laterAlreadyCovered) lines.push("Later printers: kept the existing rule.");
    // capability-except digifab:device-notices-declare-observation: it answers the setup the person just approved, no device was read.
    await platform().notifications.dispatch({ orgId, userId, eventType: "digifab.print-channels-ready", idempotencyKey: p.id,
      message: lines.join("\n"), link_url: recordAddress(null, workspace.slug, `/digifab#print-updates-${p.id}`), card: { heading: "Printer channels", body: `${lines.join("\n")}\nUndo switches updates off; channels and history stay.` },
      actions: [{ id: "pause", label: "Switch these updates off", action: "digifab:pause-discord-printer-channels", args: { destination: p.id } }],
    });
    return { ok: true as const, summary: `${lines.join("\n")}\nUse “Switch these updates off” to undo this setup. Channels and history stay.` };
  });
}

export function registerPrinterChannelProposal(): void {
  registerSettingChangeProvider(PROVIDER, { prepare: preparePrinterChannels, apply: applyPrinterChannels });
  registerProposeDiscordPrinterChannelsAction();
  registerPauseDiscordPrinterChannelsAction(pausePrinterChannels);
}

export async function pausePrinterChannels(ctx: ActionInvokeContext) {
  const db = await platform().tenants.getDb(ctx.orgId) as Kysely<DigifabDB>;
  const id = String(ctx.args?.destination ?? "");
  const row = await db.selectFrom("digifab_channels").select("credentials_enc").where("id", "=", id).where("kind", "=", "discord_template").executeTakeFirst();
  const template = row && asTemplate(await platform().integrations.decryptCredentials(ctx.orgId, row.credentials_enc));
  if (!template) return { ok: false, error: "That printer destination is no longer here." };
  await platform().exclusive.serial(`printer-channels:${ctx.orgId}:${template.server_id}`, async () => {
    await db.updateTable("digifab_channels").set({ enabled: false, updated_at: new Date() }).where("id", "=", id).execute();
    await db.updateTable("digifab_print_rules").set({ enabled: false, updated_at: new Date() }).where("channel_id", "=", id).execute();
  });
  return { ok: true, summary: "Updates switched off. Channels and their history stay." };
}
