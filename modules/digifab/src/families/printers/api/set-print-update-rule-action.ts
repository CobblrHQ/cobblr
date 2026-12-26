// Print updates through the assistant: list the rules and their channels, and make or change a rule
// (digifab:list-print-updates, digifab:set-print-update-rule). Wired in ../index.ts.
//
// What the assistant does NOT touch, on purpose: a channel's address (a secret anyone can post
// with), a rule's machine steps (what a printer does unattended), and deleting a rule. Those stay
// with the page, where the routes say so (print-rules.ts).
import { registerPrinterChannelProposal } from "./printer-channel-proposal.js";
import { platform } from "@cobblr/platform-contract";
import type { Kysely } from "kysely";
import type { DigifabDB } from "../../../db.js";

const bool = (v: unknown): boolean | undefined => (v === true || v === "true" ? true : v === false || v === "false" ? false : undefined);
const num = (v: unknown): number | undefined => (v === undefined || v === null || v === "" ? undefined : Number(v));
const text = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim() : undefined);
const SCOPES = ["all", "printer", "tag", "family"];

export function describeScope(type: string, value: string | null): string {
  if (type === "all") return value?.startsWith("except:") ? "printers linked after this setup" : "every printer";
  if (type === "printer") return `the printer ${value}`;
  if (type === "tag") return `printers tagged "${value}"`;
  return `printers of the family "${value}"`;
}

export function registerPrintUpdateActions(): void {
  registerPrinterChannelProposal();
  platform().actions.registerHandler("digifab.list-print-updates", async (ctx) => {
    const db = (await platform().tenants.getDb(ctx.orgId)) as Kysely<DigifabDB>;
    const channels = await db.selectFrom("digifab_channels").select(["id", "label", "kind", "enabled"]).orderBy("created_at", "asc").execute();
    const rules = await db
      .selectFrom("digifab_print_rules")
      .select(["id", "label", "scope_type", "scope_value", "channel_id", "events", "cadence", "cap_minutes", "message", "enabled", "last_picture_error", "last_picture_error_at"])
      .orderBy("created_at", "asc")
      .execute();
    const label = new Map(channels.map((c) => [c.id, c.label]));
    const items = rules.map((r) => ({
      id: r.id, label: r.label, covers: describeScope(r.scope_type, r.scope_value), scope_type: r.scope_type, scope_value: r.scope_value,
      channel: label.get(r.channel_id) ?? null, events: r.events, cadence: r.cadence, cap_minutes: r.cap_minutes,
      photo: (r.message as { photo?: boolean } | null)?.photo !== false, enabled: r.enabled,
      last_picture_error: r.last_picture_error ?? null, last_picture_error_at: r.last_picture_error_at ?? null,
    }));
    return {
      ok: true,
      summary: `${items.length} print update rule${items.length === 1 ? "" : "s"}, posting to ${channels.length} channel${channels.length === 1 ? "" : "s"}.`,
      data: { rules: items, channels: channels.map((c) => ({ label: c.label, kind: c.kind, enabled: c.enabled })) },
    };
  });

  platform().actions.registerHandler("digifab.set-print-update-rule", async (ctx) => {
    const a = (ctx.args ?? {}) as Record<string, unknown>;
    const db = (await platform().tenants.getDb(ctx.orgId)) as Kysely<DigifabDB>;
    const ruleId = text(a.rule_id);
    const existing = ruleId ? await db.selectFrom("digifab_print_rules").selectAll().where("id", "=", ruleId).executeTakeFirst() : undefined;
    if (ruleId && !existing) return { ok: false, error: "There is no print update rule with that id. List the print updates to see them." };

    const scopeType = text(a.scope_type)?.toLowerCase();
    if (scopeType && !SCOPES.includes(scopeType)) return { ok: false, error: "Which printers is one of: all, printer, tag, family." };
    const scopeValue = text(a.scope_value);
    const effectiveType = scopeType ?? existing?.scope_type ?? "all";
    const effectiveValue = effectiveType === "all" ? null : (scopeValue ?? (scopeType ? null : existing?.scope_value ?? null));
    if (effectiveType !== "all" && !effectiveValue) return { ok: false, error: `Say which ${effectiveType === "printer" ? "printer (its connection and device, joined by a colon)" : effectiveType} it covers.` };
    if (effectiveType === "printer" && !/^[^:]+:.+$/.test(effectiveValue!)) return { ok: false, error: "A printer is its connection and device joined by a colon, as read_fabrication_floor lists them." };

    let channelId = existing?.channel_id;
    const channelName = text(a.channel);
    if (channelName) {
      const all = await db.selectFrom("digifab_channels").select(["id", "label", "enabled"]).execute();
      const hits = all.filter((c) => c.id === channelName || c.label.toLowerCase() === channelName.toLowerCase());
      if (hits.length !== 1) return { ok: false, error: hits.length ? `More than one channel is called "${channelName}". Name one by its id.` : `There is no channel called "${channelName}". Channels are added on the Print updates page, where their address is kept.` };
      channelId = hits[0]!.id;
    }
    if (!channelId) return { ok: false, error: "Say which channel it posts to." };

    const cadence: Array<{ type: "percent" | "layers" | "minutes"; every: number }> = [];
    for (const [key, type] of [["every_percent", "percent"], ["every_layers", "layers"], ["every_minutes", "minutes"]] as const) {
      const n = num(a[key]);
      if (n === undefined) continue;
      if (!(n > 0) || n > 100000) return { ok: false, error: "How often must be a number above zero." };
      cadence.push({ type, every: n });
    }
    const photo = bool(a.photo);
    const enabled = bool(a.enabled);
    const message = { ...((existing?.message ?? {}) as Record<string, unknown>), ...(photo !== undefined ? { photo } : {}) };
    const jb = (v: unknown) => JSON.stringify(v) as never;

    if (existing) {
      const set: Record<string, unknown> = { updated_at: new Date(), channel_id: channelId };
      if (text(a.label)) set.label = text(a.label);
      if (scopeType || scopeValue) { set.scope_type = effectiveType; set.scope_value = effectiveValue; }
      if (cadence.length) set.cadence = jb(cadence);
      if (photo !== undefined) set.message = jb(message);
      if (enabled !== undefined) set.enabled = enabled;
      await db.updateTable("digifab_print_rules").set(set as never).where("id", "=", existing.id).execute();
      return { ok: true, summary: `Updated "${text(a.label) ?? existing.label}": ${describeScope(effectiveType, effectiveValue)}${enabled === false ? ", now off" : ""}.`, data: { rule_id: existing.id } };
    }
    const label = text(a.label) ?? `Updates for ${describeScope(effectiveType, effectiveValue)}`;
    const row = await db
      .insertInto("digifab_print_rules")
      .values({
        label, scope_type: effectiveType, scope_value: effectiveValue, channel_id: channelId,
        events: jb({ progress: true, completed: true, failed: true }), cadence: jb(cadence.length ? cadence : [{ type: "percent", every: 10 }]),
        cap_minutes: null, message: jb(message), pre_actions: jb([]), post_actions: jb([]), enabled: enabled ?? true,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    return { ok: true, summary: `Made "${label}": ${describeScope(effectiveType, effectiveValue)}.`, data: { rule_id: row.id } };
  });
}
