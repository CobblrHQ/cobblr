import { noticeTiming, type NoticeTiming } from "../../notice-timing.js";
import { countOf, platform } from "@cobblr/platform-contract";
import { narrowSweep } from "@cobblr/platform-contract/sweep-candidates";
import type { Kysely } from "kysely";
import type { DigifabDB } from "../../db.js";
import { fireRule, type PrintFacts } from "./print-rules.js";

export async function gatherRulePost(db: Kysely<DigifabDB>, post: { ruleId: string; connectionId: string; serial: string; printer: string; title: string; body: string }): Promise<void> {
  await db.insertInto("digifab_late_rule_posts").values({ rule_id: post.ruleId, connection_id: post.connectionId, serial: post.serial, printer: post.printer, title: post.title, body: post.body }).execute();
}

function summaryChunks(body: string): string[] {
  const chunks: string[] = [];
  let chunk = "", length = 0;
  for (const character of body) {
    const size = character.length * 2;
    if (length + size > 4000) { chunks.push(chunk); chunk = ""; length = 0; }
    chunk += character;
    length += size;
  }
  if (chunk) chunks.push(chunk);
  return chunks;
}

export async function sendLateRulePosts(db: Kysely<DigifabDB>, orgId: string, now = new Date()): Promise<void> {
  const due = await db.transaction().execute(async (trx) => {
    const rows = await trx.selectFrom("digifab_late_rule_posts as p")
      .innerJoin("digifab_print_rules as r", "r.id", "p.rule_id")
      .innerJoin("digifab_channels as c", "c.id", "r.channel_id")
      .select(["p.id", "p.printer", "p.title", "p.body", "p.connection_id", "p.serial", "c.id as channel_id", "c.kind", "c.credentials_enc", "c.enabled", "r.enabled as rule_enabled"])
      .where("p.delivered_at", "is", null).where("p.ready_at", "<=", now).orderBy("p.created_at")
      .limit(1000).forUpdate("p").skipLocked().execute();
    // A lease survives process loss without holding a connection during delivery.
    if (rows.length) await trx.updateTable("digifab_late_rule_posts")
      .set({ ready_at: new Date(now.getTime() + 5 * 60_000) }).where("id", "in", rows.map((r) => r.id)).execute();
    return rows;
  });
  const channels = new Map<string, typeof due>();
  for (const row of due) {
    const destination = row.kind === "discord_template" ? row.channel_id + ":" + row.connection_id + ":" + row.serial : row.channel_id;
    const rows = channels.get(destination) ?? [];
    rows.push(row);
    channels.set(destination, rows);
  }
  const delivered: string[] = [];
  for (const rows of channels.values()) {
    try {
      const active = rows.filter((r) => r.enabled && r.rule_enabled);
      if (active.length) {
        const first = active[0]!;
        const facts: PrintFacts & { timing: NoticeTiming } = { timing: noticeTiming(true, null, now), printer: first.printer, model: null, event: "completed", percent: null, remaining_min: null, elapsed_min: null, layer: null, total_layers: null, nozzle: null, bed: null };
        const creds = await platform().integrations.decryptCredentials(orgId, first.credentials_enc);
        const body = active.map((r) => r.title + "\n" + r.body).join("\n\n");
        for (const part of summaryChunks(body)) await fireRule(orgId, first.connection_id, first.serial, String(first.kind), creds,
          { photo: false }, facts, undefined, undefined, undefined,
          { title: countOf(active.length, "print update") + " found late", body: part });
      }
      delivered.push(...rows.map((r) => r.id));
    } catch (error) {
      platform().health.notePassFailure("digifab.late-rule-posts", orgId, error);
    }
  }
  if (delivered.length) await db.updateTable("digifab_late_rule_posts").set({ delivered_at: now }).where("id", "in", delivered).execute();
  await db.deleteFrom("digifab_late_rule_posts").where("delivered_at", "<", new Date(now.getTime() - 7 * 86_400_000)).execute();
}

export function lateRulePostsPass(read?: Parameters<typeof narrowSweep>[2]) {
  return narrowSweep({ name: "digifab.late-rule-posts", module: "digifab", everyMs: 30_000,
    visit: async ({ orgId, db }) => { await sendLateRulePosts(db as Kysely<DigifabDB>, orgId); },
  }, async ({ db }) => !!await (db as Kysely<DigifabDB>).selectFrom("digifab_late_rule_posts").select("id").where("delivered_at", "is", null).limit(1).executeTakeFirst(), read);
}

export function registerLateRulePosts(): void {
  // SAYS-WHY: evaluatePrintRules explained each post when it was gathered; this pass only delivers what is saved.
  platform().sweeps.register(lateRulePostsPass());
}
