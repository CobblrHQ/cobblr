import { connectedServiceFetch, redactConnectionReply } from "@cobblr/platform-contract/connected-service-fetch";
import type { RuleTelemetry } from "../../rule-telemetry.js";
import { gatherRulePost } from "./late-rule-posts.js";
import { ObservationWatch, timingWords, type NoticeTiming } from "../../notice-timing.js";
// Configurable print-update rules — the "post a photo + status to Discord as the
// print runs" flow (the OctoEverywhere experience), but fully user-defined:
//
//   destination (a Discord channel)  ×  scope (a printer / class / all)
//     ×  cadence (stackable "every N %/min/layers", whichever-comes-first, with an
//        optional "no more than once every N min" cap)
//     ×  message (a {{param}} template → a rich Discord embed + the live photo)
//
// The engine runs off LIVE TELEMETRY (evaluatePrintRules is called from the pump
// on every status write), so prints started on the machine are covered — not just
// jobs queued through Cobblr.

// EGRESS-FILE: vendor-fixed - a Discord webhook, held to the https://discord.com/api/webhooks/ address before the send
import { MACHINE_KIND } from "./loaded-spools.js";
import { platform } from "@cobblr/platform-contract";
import { escapeDiscord } from "@cobblr/platform-contract/discord-text";
import { sql, type Kysely } from "kysely";
import type { DigifabDB } from "../../db.js";
import { bambuLanDriverFor } from "./bambu/bambu-lan.js";
import { sendPrinterControl } from "../../control-guard.js";
import { TEMPLATE_KIND, asTemplate, postToPrinterChannel, printerSubject } from "./discord-template.js";
import { printerTraits, scopeMatches, type PrinterTraits } from "./print-rule-scope.js";
import { keepPost, noticeOutsidePost } from "./print-rule-posts.js";
import { currentPicture, lastKeptPicture, rememberPicture, type CameraReader } from "./camera/camera-feed.js";
import { takeCameraPictureOrWhy } from "./camera/take-picture.js";

export type Cadence = { type: "percent" | "minutes" | "layers"; every: number };
export type RuleEvents = { started?: boolean; progress?: boolean; completed?: boolean; failed?: boolean };
export type RuleMessage = { title?: string; body?: string; photo?: boolean };
export type PrintEvent = "started" | "progress" | "completed" | "failed";
// A pre/post hook step: run a printer control (e.g. chamber light on) or wait.
// Lets a rule light the chamber, settle, shoot the photo, then turn it off.
export type RuleStep = { control: string; params?: Record<string, unknown> } | { wait_ms: number };
export interface RuleHooks {
  pre?: RuleStep[];
  post?: RuleStep[];
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, Math.min(60_000, Math.max(0, ms))));

/** Run a hook sequence on a printer (best-effort). A control runs via the LAN
 *  driver (light/pause/…); a wait pauses. Caps each wait at 60s. */
async function runSteps(orgId: string, connectionId: string, serial: string, steps: RuleStep[]): Promise<void> {
  for (const s of steps) {
    if ("wait_ms" in s) { await sleep(s.wait_ms); continue; }
    try {
      const driver = await bambuLanDriverFor(orgId, connectionId, serial);
      // The same guard as the card's buttons: a step that moves or heats never reaches a printer that is printing.
      const db = (await platform().tenants.getDb(orgId)) as Kysely<DigifabDB>;
      const sent = await sendPrinterControl(db, { orgId, recordKind: MACHINE_KIND, connectionId, deviceId: serial, id: s.control, params: s.params, driver });
      if (!sent.ok) console.warn(`[digifab] print rule step "${s.control}" (${serial}): ${sent.message}`);
    } catch {
      /* a hook step failing never blocks the rest */
    }
  }
}

// ── The default template (≈ the OctoEverywhere card) — used when a rule leaves a
//    field blank, so it works with zero setup. {{param}} list is in buildParams. ──
export const DEFAULT_TITLE = "{{printer}} · Print {{event}}";
export const DEFAULT_BODY =
  "**{{model}}**\nProgress · {{percent}}\nRemaining · {{remaining}}\nElapsed · {{elapsed}}\nReason · {{reason}}";

const COLOR: Record<PrintEvent, number> = {
  started: 0x5865f2, // blurple
  progress: 0x4f86c6, // blue
  completed: 0x2ecc71, // green
  failed: 0xe74c3c, // red
};
const EVENT_LABEL: Record<PrintEvent, string> = {
  started: "started",
  progress: "progress",
  completed: "complete",
  failed: "failed",
};

/** `{{param}}` substitution. A line whose only dynamic content resolves empty is
 *  DROPPED (so "Remaining · " never litters the message when a printer doesn't
 *  report that field); a static line, or one with at least one filled param, is
 *  kept. */
export function renderTemplate(tpl: string, params: Record<string, string>, say: (value: string) => string = (v) => v): string {
  return tpl
    .split("\n")
    .filter((line) => {
      const refs = [...line.matchAll(/\{\{\s*(\w+)\s*\}\}/g)].map((m) => m[1]!);
      if (refs.length === 0) return true; // static line — keep
      return refs.some((k) => params[k] != null && params[k] !== ""); // keep if any ref has a value
    })
    .map((line) => line.replace(/\{\{\s*(\w+)\s*\}\}/g, (_, k: string) => say(params[k] ?? "")))
    .join("\n")
    .trim();
}

function fmtDur(min?: number | null): string {
  if (min == null || min < 0) return "";
  const h = Math.floor(min / 60);
  const m = Math.round(min % 60);
  return h ? `${h}h ${m}m` : `${m}m`;
}

/** Telemetry distilled into the values a template can reference. */
export interface PrintFacts {
  printer: string;
  model: string | null;
  event: PrintEvent;
  percent: number | null; // 0..100
  remaining_min: number | null;
  elapsed_min: number | null;
  layer: number | null;
  total_layers: number | null;
  nozzle: number | null;
  bed: number | null;
  /** Why a failed print failed, in the printer's own words, when it says. */
  reason?: string | null;
  timing?: NoticeTiming;
}

/** "Print started" is the new print's own numbers or none: a printer's last report of the print before still
 *  reads 100% and no time left for a moment after the next begins, and that is not this print. PURE. */
export function settleFacts(f: PrintFacts): PrintFacts {
  if (f.event !== "started") return f;
  const looksOver = (f.percent != null && f.percent >= 100) || f.remaining_min === 0 || (f.layer != null && f.total_layers != null && f.total_layers > 0 && f.layer >= f.total_layers);
  return looksOver ? { ...f, percent: null, remaining_min: null, elapsed_min: null, layer: null, total_layers: null } : f;
}

export function buildParams(f: PrintFacts): Record<string, string> {
  const p: Record<string, string> = {
    printer: f.printer,
    event: EVENT_LABEL[f.event],
    model: f.model ?? "",
    percent: f.percent != null ? `${Math.round(f.percent)}%` : "",
    remaining: fmtDur(f.remaining_min),
    elapsed: fmtDur(f.elapsed_min),
    layer: f.layer != null ? String(f.layer) : "",
    total_layers: f.total_layers != null ? String(f.total_layers) : "",
    nozzle: f.nozzle != null ? `${Math.round(f.nozzle)}°` : "",
    bed: f.bed != null ? `${Math.round(f.bed)}°` : "",
    reason: f.reason ?? "",
  };
  // {{eta}} = wall-clock finish time, server TZ.
  if (f.remaining_min != null && f.remaining_min >= 0) {
    const eta = new Date(Date.now() + f.remaining_min * 60_000);
    p.eta = eta.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  } else {
    p.eta = "";
  }
  return p;
}

/** The embed a print update is: the card in a webhook post and in a channel Cobblr posts to. */
export function printEmbed(o: { title: string; body: string; event: PrintEvent; photo?: Buffer | null }): Record<string, unknown> {
  const embed: Record<string, unknown> = {
    title: o.title.slice(0, 256),
    description: o.body.slice(0, 4096),
    color: COLOR[o.event],
  };
  if (o.photo && o.photo.length) embed.image = { url: "attachment://frame.jpg" };
  return embed;
}

/** Post a rich embed (+ optional photo, uploaded as an attachment so a LAN camera
 *  with no public URL still shows) to a Discord webhook. SSRF-locked to Discord. */
export async function postDiscord(
  webhookUrl: string,
  o: { title: string; body: string; event: PrintEvent; photo?: Buffer | null },
): Promise<void> {
  if (
    !webhookUrl.startsWith("https://discord.com/api/webhooks/") &&
    !webhookUrl.startsWith("https://discordapp.com/api/webhooks/")
  ) {
    throw new Error("discord: webhook must be a https://discord.com/api/webhooks/ address");
  }
  const embed = printEmbed(o);

  if (o.photo && o.photo.length) {
    // multipart: payload_json + the frame as files[0], referenced by the embed.
    const form = new FormData();
    form.append("payload_json", JSON.stringify({ embeds: [embed] }));
    form.append("files[0]", new Blob([new Uint8Array(o.photo)], { type: "image/jpeg" }), "frame.jpg");
    const res = await connectedServiceFetch(webhookUrl, { method: "POST", body: form });
    if (!res.ok) throw new Error(`discord: ${res.status} ${redactConnectionReply(await res.text().catch(() => ""), webhookUrl).slice(0, 200)}`);
    return;
  }
  const res = await connectedServiceFetch(webhookUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ embeds: [embed] }),
  });
  if (!res.ok) throw new Error(`discord: ${res.status} ${redactConnectionReply(await res.text().catch(() => ""), webhookUrl).slice(0, 200)}`);
}

// ── Cadence ────────────────────────────────────────────────────────────────────
/** Does any stacked cadence condition cross since the last fire (whichever-comes-
 *  first / OR), and is the "no more than once per cap" floor satisfied? */
export function cadenceDue(
  cadence: Cadence[],
  cap_minutes: number | null,
  prev: { last_percent: number | null; last_layer: number | null; last_fire_at: Date | null },
  cur: { percent: number | null; layer: number | null; now: number },
): boolean {
  // Cap floor — never more than once per cap_minutes.
  if (cap_minutes != null && prev.last_fire_at && cur.now - prev.last_fire_at.getTime() < cap_minutes * 60_000) {
    return false;
  }
  for (const c of cadence) {
    if (c.every <= 0) continue;
    if (c.type === "percent" && cur.percent != null && cur.percent >= (prev.last_percent ?? 0) + c.every) return true;
    if (c.type === "layers" && cur.layer != null && cur.layer >= (prev.last_layer ?? 0) + c.every) return true;
    if (c.type === "minutes" && prev.last_fire_at && cur.now - prev.last_fire_at.getTime() >= c.every * 60_000) return true;
  }
  return false;
}

/** A picture older than this is not "when it happens": the head may have moved off the bed since. */
const FRESH_PICTURE_MS = 15_000;

/** The picture a post carries: the one the camera feed took a moment ago (so a rule's photo and the failure
 *  watch's reading are the same picture, and the camera is asked once), else one taken now through the one
 *  camera path there is, whichever way it is reached (a Bambu on the cloud only still has one). When there is
 *  none, the reason. A rule's own photo choice is enough: the camera watch is a different question. */
async function grabPhoto(orgId: string, connectionId: string, serial: string): Promise<{ photo: Buffer | null; why: string | null; takenAt?: Date }> {
  const shared = currentPicture(connectionId, serial, FRESH_PICTURE_MS);
  if (shared) return { photo: shared, why: null, takenAt: lastKeptPicture(connectionId, serial)?.at };
  try {
    const db = (await platform().tenants.getDb(orgId)) as Kysely<DigifabDB>;
    const got = await takeCameraPictureOrWhy(db, orgId, connectionId, serial);
    if (got.jpeg) rememberPicture(connectionId, serial, got.jpeg);
    return got.jpeg ? { photo: got.jpeg, why: null, takenAt: new Date() } : { photo: null, why: got.why };
  } catch (e) {
    return { photo: null, why: `the camera could not be asked (${(e as Error).message.slice(0, 80)})` };
  }
}

/** Render + deliver one rule's message for a printer. */
export async function fireRule(
  orgId: string,
  connectionId: string,
  serial: string,
  channelKind: string,
  creds: Record<string, unknown>,
  message: RuleMessage,
  facts: PrintFacts & { timing: NoticeTiming },
  hooks?: RuleHooks,
  keep?: (post: { title: string; body: string; photo: Buffer | null }) => Promise<unknown>,
  notePicture?: (why: string | null) => Promise<void>,
  rendered?: { title: string; body: string },
  onDelivery?: (accepted: boolean) => Promise<void>,
): Promise<void> {
  // PRE hook (e.g. chamber light on + settle) runs BEFORE the photo is grabbed.
  if (hooks?.pre?.length) await runSteps(orgId, connectionId, serial, hooks.pre);
  const params = buildParams(facts);
  if (facts.reason === "Stopped at the printer") params.event = "stopped";
  const wantsPhoto = message.photo !== false && facts.event !== "failed";
  const got: { photo: Buffer | null; why: string | null; takenAt?: Date } = wantsPhoto ? await grabPhoto(orgId, connectionId, serial) : { photo: null, why: null };
  const photo = got.photo;
  const noPicture = got.why ? `No picture: ${got.why}` : facts.event === "failed" && message.photo !== false ? "No new picture was requested: the safety notice is sent immediately." : "";
  if (wantsPhoto) await notePicture?.(got.why).catch(() => {});
  const zone = facts.timing.kind === "late" || got.takenAt ? (await platform().orgs?.get(orgId).catch(() => null))?.time_zone || "UTC" : "UTC";
  const when = facts.timing ? timingWords(facts.timing, zone) : "";
  const pictureTime = got.takenAt ? "Camera picture taken " + got.takenAt.toLocaleString("en-GB", { timeZone: zone }) : "";
  const title = rendered?.title ?? [renderTemplate(message.title || DEFAULT_TITLE, params), when].filter(Boolean).join(" · ");
  // A body the person wrote without {{reason}} still says why a print failed.
  const reasonLine = facts.event === "failed" && facts.reason && message.body && !/\{\{\s*reason\s*\}\}/.test(message.body) ? `Reason · ${facts.reason}` : "";
  const body = rendered?.body ?? [when, pictureTime, renderTemplate(message.body || DEFAULT_BODY, params), reasonLine, noPicture].filter(Boolean).join("\n");
  // Discord reads the embed's description as markdown: what the printer or the
  // file supplied (a model called P1P1_0.4n_0.10mm_PETG.3mf) is escaped there;
  // the template's own **bold** is the person's and stays. The copy kept in
  // Cobblr is the plain `body`.
  const discordBody = rendered ? escapeDiscord(rendered.body) : [escapeDiscord(when), escapeDiscord(pictureTime), renderTemplate(message.body || DEFAULT_BODY, params, escapeDiscord), escapeDiscord(reasonLine), escapeDiscord(noPicture)].filter(Boolean).join("\n");

  try {
    if (channelKind === "discord_bot") {
      // PAID tier — delivered by the cloud overlay's managed Cobblr bot. Open core
      // holds no bot token; it hands the rendered message off via the connector
      // seam. In the FREE image no `discord-bot` connector is registered, so this
      // throws and the caller (a try/catch per rule) simply skips it — a bot
      // channel only exists in a workspace whose overlay can fulfil it anyway.
      const delivered = await platform().integrations.invokeConnector(
        "discord-bot",
        {
          orgId,
          rowId: "",
          credentials: {},
          args: {
            guild_id: String(creds.guild_id ?? ""),
            channel_id: String(creds.channel_id ?? ""),
            brand_name: creds.brand_name ?? null,
            brand_avatar: creds.brand_avatar ?? null,
            title,
            body: discordBody,
            event: facts.event,
            photo_b64: photo ? photo.toString("base64") : null,
          },
        },
        "deliver",
      );
      if (delivered && typeof delivered === "object" && "ok" in delivered && delivered.ok === false) throw new Error("The printer channel did not accept the message.");
    } else if (channelKind === TEMPLATE_KIND) {
      // A channel template: this printer's own channel in a linked Discord server,
      // made on first use. See ./discord-template.ts.
      const template = asTemplate(creds);
      if (!template) throw new Error("The printer channel settings are incomplete.");
      await postToPrinterChannel(orgId, template, printerSubject(connectionId, serial, facts.printer), { embeds: [printEmbed({ title, body, event: facts.event, photo })], photo });
    } else {
      // FREE tier — post straight to the channel's incoming webhook.
      const webhook = String(creds.webhook_url ?? "");
      if (!webhook) throw new Error("The printer rule has no delivery address.");
      await postDiscord(webhook, { title, body: discordBody, event: facts.event, photo });
    }
  } catch (error) {
    await onDelivery?.(false).catch(() => {});
    throw error;
  }
  await onDelivery?.(true).catch(() => {});

  // The post stays in Cobblr, words and picture (best-effort; never undoes the delivery).
  if (keep) await keep({ title, body, photo }).catch(() => {});

  // POST hook (e.g. wait 1s, chamber light off) runs AFTER delivery.
  if (hooks?.post?.length) await runSteps(orgId, connectionId, serial, hooks.post);
}

/** Say on the rule why its last picture could not be taken, or clear it once one was. Written only when it changes. */
async function notePictureError(db: Kysely<DigifabDB>, ruleId: string, why: string | null): Promise<void> {
  const row = await db.selectFrom("digifab_print_rules").select("last_picture_error").where("id", "=", ruleId).executeTakeFirst();
  if (!row || (row.last_picture_error ?? null) === why) return;
  await db.updateTable("digifab_print_rules").set({ last_picture_error: why, last_picture_error_at: why ? new Date() : null }).where("id", "=", ruleId).execute();
}

const PRINTING = new Set(["printing", "paused"]);

/**
 * Map prev/current state to a lifecycle event, or "progress" while running.
 *
 * A lifecycle event is a TRANSITION, so it needs two states to compare. With no
 * previous state there is nothing to transition FROM, and a printer that is
 * already printing the first time we look at it has not just started — we have
 * just arrived. Saying "Print started" there is a lie told confidently, and it
 * is the one people notice: an api restart mid-print announced a new print at
 * 43% and again at 49% (2026-08-29, right after a promote and a canary roll).
 *
 * So an unknown previous state yields "progress" (cadence-gated, and silent on
 * a fresh cadence baseline) rather than "started". The cost is a genuinely new
 * print going unannounced when its very first report is the one that starts it
 * — which can only happen for a printer we have never persisted a state for,
 * since the pump reads the last state back from the database.
 */
export function eventFor(prevState: string | null, state: string | null): PrintEvent | null {
  const now = state ?? "";
  const was = prevState ?? "";
  if (now === "printing" && was && was !== "printing" && was !== "paused") return "started";
  if (now === "completed" && PRINTING.has(was)) return "completed";
  if ((now === "failed" || now === "cancelled") && PRINTING.has(was)) return "failed";
  if (now === "printing") return "progress";
  return null;
}

export type { RuleTelemetry };

const ruleObservations = new ObservationWatch();
/** A print that ended longer ago than this is no news. */
const PENDING_READING_KEPT_MS = 2 * 86_400_000;

/** Evaluate every print-update rule that covers this printer against one telemetry
 *  tick. A finish must be saved before its caller advances the telemetry baseline. */
export async function evaluatePrintRules(
  db: Kysely<DigifabDB>,
  orgId: string,
  connectionId: string,
  serial: string,
  t: RuleTelemetry,
): Promise<void> {
  return platform().activity.decision("The printer reading reached a saved print-update rule.", async () => {
    // Kept before the caller saves this reading: the next one says nothing ended.
    const ended = !!t.prevState && t.prevState !== t.state && ["completed", "failed", "cancelled"].includes(t.state ?? "");
    if (ended) {
      await db.insertInto("digifab_pending_rule_readings").values({ connection_id: connectionId, serial,
        event_key: JSON.stringify([t.jobKey, t.prevState, t.state]), telemetry: JSON.stringify({ ...t, observedAt: t.observedAt ?? new Date() }) })
        .onConflict((oc) => oc.columns(["connection_id", "serial", "event_key"]).doNothing()).execute();
    }
    // From here a fault keeps the reading for the next try and never holds up the printer's own status.
    try {
      const pending = await db.selectFrom("digifab_pending_rule_readings").selectAll()
        .where("connection_id", "=", connectionId).where("serial", "=", serial).execute();
      for (const row of pending) {
        const saved = row.telemetry;
        const observedAt = new Date(saved.observedAt);
        if (Date.now() - observedAt.getTime() < PENDING_READING_KEPT_MS) {
          await evaluatePrintRulesInChain(db, orgId, connectionId, serial, { ...saved, observedAt, lastKnownAt: saved.lastKnownAt ? new Date(saved.lastKnownAt) : null });
        }
        await db.deleteFrom("digifab_pending_rule_readings").where("id", "=", row.id).execute();
      }
      if (!ended) await evaluatePrintRulesInChain(db, orgId, connectionId, serial, t);
    } catch (err) {
      platform().health.notePassFailure("digifab.print-update-rules", orgId, err);
    }
  }, orgId);
}

async function evaluatePrintRulesInChain(db: Kysely<DigifabDB>, orgId: string, connectionId: string, serial: string, t: RuleTelemetry): Promise<void> {
  const machine = await db.selectFrom("digifab_device_links").select("machine_id").where("connection_id", "=", connectionId).where("remote_device_id", "=", serial).executeTakeFirst();
  const note = async (ruleId: string, why: string, held: boolean, said?: string): Promise<void> => {
    if (!machine?.machine_id) return;
    const [module, entityType] = MACHINE_KIND.split(":") as [string, string];
    await platform().activity.explain({ orgId, ref: { module, entityType, entityId: machine.machine_id },
      said: said ?? (held ? "A print-update message was held back." : "A print-update rule became due."),
      because: { rule: why, leftAlone: held, subject: `print-rule:${ruleId}:${t.jobKey ?? "current"}` } });
  };
  const timing = ruleObservations.observe(orgId + ":" + connectionId + ":" + serial, t.lastKnownAt ?? null, t.observedAt ?? new Date(), 120_000, !["completed", "failed", "cancelled"].includes(t.state ?? ""));
  const ev = eventFor(t.prevState, t.state) ?? (timing.kind === "late" && t.prevState && t.prevState !== t.state
    ? t.state === "completed" ? "completed" : t.state === "failed" || t.state === "cancelled" ? "failed" : null
    : null);
  if (!ev) return;

  const rules = await db
    .selectFrom("digifab_print_rules as r")
    .innerJoin("digifab_channels as c", "c.id", "r.channel_id")
    .select([
      "r.id as rule_id", "r.scope_type", "r.scope_value", "r.events", "r.cadence",
      "r.cap_minutes", "r.message", "r.pre_actions", "r.post_actions", "c.credentials_enc", "c.kind as channel_kind", "c.label as channel_label",
    ])
    .where("r.enabled", "=", true)
    .where("c.enabled", "=", true)
    .execute();
  if (!rules.length) return;

  const me = `${connectionId}:${serial}`;
  const now = Date.now();
  // elapsed, estimated from progress + remaining (avoids tracking a session start).
  const elapsed_min =
    t.percent != null && t.percent > 0 && t.percent < 100 && t.remaining_min != null
      ? (t.remaining_min * t.percent) / (100 - t.percent)
      : null;
  const facts = { ...settleFacts({
    timing,
    printer: t.deviceName,
    model: t.model,
    event: ev,
    percent: t.percent,
    remaining_min: t.remaining_min,
    elapsed_min,
    layer: t.layer,
    total_layers: t.total_layers,
    nozzle: t.nozzle,
    bed: t.bed,
    reason: ev === "failed" ? (t.state === "cancelled" ? "Stopped at the printer" : t.reason ?? null) : null,
  }), timing };

  const states = new Map((await db.selectFrom("digifab_print_rule_state")
    .select(["rule_id", "job_key", "last_percent", "last_layer", "last_fire_at"])
    .where("rule_id", "in", rules.map((r) => r.rule_id)).where("serial", "=", serial).execute())
    .map((row) => [row.rule_id, row]));
  const zone = timing.kind === "late" ? (await platform().orgs?.get(orgId).catch(() => null))?.time_zone || "UTC" : "UTC";
  let traits: PrinterTraits | null = null;
  let storageFailure: unknown;
  for (const r of rules) {
    let savingFinish = ev === "completed";
    try {
      // Scope match: all printers, this printer, or a tag or family it belongs to.
      if (r.scope_type === "tag" || r.scope_type === "family") traits ??= await printerTraits(db, connectionId, serial);
      if (!scopeMatches(r.scope_type, r.scope_value, me, traits ?? { tags: [], family: [] })) continue;
      const events = (r.events ?? {}) as RuleEvents;
      if (!events[ev]) continue;
      if (timing.kind === "late" && (ev === "started" || ev === "progress")) continue;

      const prev = states.get(r.rule_id);

      const newJob = !prev || prev.job_key !== t.jobKey;
      // Progress events are cadence-gated; lifecycle events (started/completed/
      // failed) fire once on the transition.
      if (ev === "progress") {
        // A brand-new print just baselines the cadence clocks (no immediate ping).
        if (newJob) {
          // `fired: []` re-arms started/completed/failed for the new print —
          // without it the previous print's announcements would suppress this
          // one's.
          await upsertState(db, r.rule_id, serial, { job_key: t.jobKey, last_percent: t.percent ?? 0, last_layer: t.layer ?? 0, last_fire_at: new Date(now), fired: [] });
          await note(r.rule_id, "A newly seen print starts the progress clocks; it does not send a progress message immediately.", true);
          continue;
        }
        const due = cadenceDue(
          (r.cadence ?? []) as Cadence[],
          r.cap_minutes,
          { last_percent: prev.last_percent, last_layer: prev.last_layer, last_fire_at: prev.last_fire_at },
          { percent: t.percent, layer: t.layer, now },
        );
        if (!due) { await note(r.rule_id, "The saved progress cadence or minimum interval has not reached its next step.", true); continue; }
      }

      if (timing.kind === "late" && ev === "completed") {
        const params = buildParams(facts);
        const title = renderTemplate(((r.message ?? {}) as RuleMessage).title || DEFAULT_TITLE, params) + " · " + timingWords(timing, zone);
        const body = renderTemplate(((r.message ?? {}) as RuleMessage).body || DEFAULT_BODY, params);
        savingFinish = true;
        const claimed = await db.transaction().execute(async (trx) => {
          if (!await claimLifecycle(trx, r.rule_id, serial, t.jobKey, ev, {
            last_percent: t.percent ?? prev?.last_percent ?? 0, last_layer: t.layer ?? prev?.last_layer ?? 0, last_fire_at: new Date(now),
          })) return false;
          await gatherRulePost(trx, { ruleId: r.rule_id, connectionId, serial, printer: facts.printer, title, body });
          return true;
        });
        savingFinish = false;
        if (claimed) {
          await note(r.rule_id, "The finish was found after a gap, so it is told with its time, together with other late updates.", false, "A print-update message found late was gathered.");
          await keepPost(db, orgId, { ruleId: r.rule_id, connectionId, serial, event: ev, title, body, channel: r.channel_label ?? null, photo: null }).catch(() => null);
          await noticeOutsidePost(db, orgId, { connectionId, serial, event: ev, title, photoFileId: null, printKey: t.jobKey, timing });
        }
        continue;
      }

      // A LIFECYCLE event is claimed per (rule, printer, print, event) — not
      // per moment. `claimFire` below compares against the row THIS process
      // just read, which stops two processes racing on the same read but not
      // the same transition seen a few seconds apart: prod announced the print
      // finishing, the canary saw the same finish on its own next tick, read
      // the row fresh, matched its own read, and announced it again. Progress
      // hid the problem because the cadence cap suppressed the second process;
      // started/completed/failed skip the cadence entirely, so they doubled
      // (reported 2026-08-29, after the concurrent-race fix had already landed).
      if (ev !== "progress") {
        const claimedEvent = await claimLifecycle(db, r.rule_id, serial, t.jobKey, ev, {
          last_percent: t.percent ?? prev?.last_percent ?? 0,
          last_layer: t.layer ?? prev?.last_layer ?? 0,
          last_fire_at: new Date(now),
        });
        if (!claimedEvent) { await note(r.rule_id, "This print event already has a claimed delivery attempt. It is not sent twice; the earlier attempt keeps its outcome.", true); continue; }
      }

      savingFinish = false;
      const creds = await platform().integrations.decryptCredentials(orgId, r.credentials_enc);
      const kind = String(r.channel_kind ?? "discord");
      if (kind === TEMPLATE_KIND && !asTemplate(creds)) { await note(r.rule_id, "This rule’s printer-channel settings are incomplete, so no post can be sent.", true); continue; }
      if (kind !== "discord_bot" && kind !== TEMPLATE_KIND && !creds.webhook_url) { await note(r.rule_id, "This rule has no configured delivery address, so no post can be sent.", true); continue; } // webhook channel with no URL

      // CLAIM the cadence slot before firing. The write advances the state so
      // this process's next poll won't re-fire — but it is also what stops a
      // SECOND process from firing the same slot at all, which is the whole
      // reason it is a conditional update rather than an upsert.
      //
      // Every api process runs its own telemetry pump, and more than one api
      // now runs against a single database (the canary channel, and briefly a
      // rolling deploy). Both pumps read the same `prev`, both find the cadence
      // due, and both used to write and post: a workspace's printer posted its
      // progress to Discord twice, every time, for weeks (2026-08-29). Only the
      // process whose UPDATE actually matched the row it read may post.
      if (ev === "progress") {
        const claimed = await claimFire(db, r.rule_id, serial, prev ?? null, {
          job_key: t.jobKey,
          last_percent: t.percent ?? prev?.last_percent ?? 0,
          last_layer: t.layer ?? prev?.last_layer ?? 0,
          last_fire_at: new Date(now),
        });
        if (!claimed) { await note(r.rule_id, "Another server already claimed this progress step and owns its delivery attempt.", true); continue; }
      }
      // Say what went out, and from which process. A duplicate card was
      // diagnosed twice from reasoning alone because nothing recorded a fire;
      // one line makes the next one readable straight off the box.
      console.log(`[digifab] print-rule ${r.rule_id} → ${ev} for ${serial} (${t.percent ?? "?"}%)`);
      // Fire DETACHED — the pre/post hook delays (light settle, etc.) must
      // never block the telemetry poll.
      await note(r.rule_id, "This reading met the enabled rule's event, scope, cadence and send cap.", false);
      const hooks: RuleHooks = { pre: (r.pre_actions ?? []) as RuleStep[], post: (r.post_actions ?? []) as RuleStep[] };
      const keep = async (post: { title: string; body: string; photo: Buffer | null }) => {
        const photoFileId = await keepPost(db, orgId, { ruleId: r.rule_id, connectionId, serial, event: ev, channel: r.channel_label ?? null, ...post });
        await noticeOutsidePost(db, orgId, { connectionId, serial, event: ev, title: post.title, photoFileId, printKey: t.jobKey, timing });
      };
      const notePicture = (why: string | null) => notePictureError(db, r.rule_id, why);
      void fireRule(orgId, connectionId, serial, kind, creds, (r.message ?? {}) as RuleMessage, facts, ev === "failed" ? undefined : hooks, keep, notePicture, undefined,
        (accepted) => note(r.rule_id, accepted ? "The configured channel completed the print-update delivery attempt." : "The configured channel did not confirm this print-update attempt. The claimed event is not blindly resent.", !accepted, accepted ? "The print-update message was accepted." : "The print-update message could not be confirmed."))
        .catch(() => {});
    } catch (error) {
      if (savingFinish) storageFailure = error;
    }
  }
  if (storageFailure) throw storageFailure;
}

/**
 * Take the next fire slot for (rule, printer), or report that somebody else
 * already has it. Returns true ONLY to the caller whose write landed.
 *
 * `prev` is the state row this decision was made from. The UPDATE re-states it
 * as a WHERE, so it matches only while the row is still the one that was read
 * (compare-and-set); a racing process finds 0 rows and does not post. When
 * there was no row, the INSERT itself is the claim and the loser conflicts.
 *
 * `is not distinct from` rather than `=`, because a fresh row's last_fire_at
 * can be null and `null = null` is null, which would match nothing and wedge
 * the rule permanently.
 */
export async function claimFire(
  db: Kysely<DigifabDB>,
  rule_id: string,
  serial: string,
  prev: { job_key: string | null; last_percent: number | null; last_layer: number | null; last_fire_at: Date | null } | null,
  next: { job_key: string | null; last_percent: number | null; last_layer: number | null; last_fire_at: Date | null },
): Promise<boolean> {
  if (!prev) {
    const inserted = await db
      .insertInto("digifab_print_rule_state")
      .values({ rule_id, serial, ...next })
      .onConflict((oc) => oc.columns(["rule_id", "serial"]).doNothing())
      .returning("rule_id")
      .executeTakeFirst()
      .catch(() => undefined);
    return !!inserted;
  }
  const won = await db
    .updateTable("digifab_print_rule_state")
    .set(next)
    .where("rule_id", "=", rule_id)
    .where("serial", "=", serial)
    .where(sql<boolean>`last_fire_at is not distinct from ${prev.last_fire_at}`)
    .where(sql<boolean>`job_key is not distinct from ${prev.job_key}`)
    .returning("rule_id")
    .executeTakeFirst()
    .catch(() => undefined);
  return !!won;
}

/**
 * Announce a lifecycle event ONCE for this print, whichever process gets there
 * first. Returns true only to the caller whose write landed.
 *
 * One statement, so the check and the record cannot be split by a second
 * process arriving between them. The DO UPDATE's own WHERE is the guard: it
 * matches when the print has changed (a new print re-arms every event) or when
 * this event is not already in `fired`. An unchanged print whose event is
 * recorded updates no row, and the caller stays quiet.
 */
export async function claimLifecycle(
  db: Kysely<DigifabDB>,
  rule_id: string,
  serial: string,
  job_key: string | null,
  event: PrintEvent,
  v: { last_percent: number | null; last_layer: number | null; last_fire_at: Date | null },
): Promise<boolean> {
  const one = JSON.stringify([event]);
  const rows = await sql<{ rule_id: string }>`
    insert into digifab_print_rule_state
      (rule_id, serial, job_key, last_percent, last_layer, last_fire_at, fired)
    values (${rule_id}, ${serial}, ${job_key}, ${v.last_percent}, ${v.last_layer}, ${v.last_fire_at}, ${one}::jsonb)
    on conflict (rule_id, serial) do update set
      job_key = excluded.job_key,
      last_percent = excluded.last_percent,
      last_layer = excluded.last_layer,
      last_fire_at = excluded.last_fire_at,
      fired = case
        when digifab_print_rule_state.job_key is distinct from excluded.job_key then excluded.fired
        else digifab_print_rule_state.fired || excluded.fired
      end
    where digifab_print_rule_state.job_key is distinct from excluded.job_key
       or not (digifab_print_rule_state.fired @> excluded.fired)
    returning digifab_print_rule_state.rule_id
  `
    .execute(db)
    .catch(() => ({ rows: [] as { rule_id: string }[] }));
  return rows.rows.length > 0;
}

async function upsertState(
  db: Kysely<DigifabDB>,
  rule_id: string,
  serial: string,
  v: { job_key: string | null; last_percent: number | null; last_layer: number | null; last_fire_at: Date | null; fired?: string[] },
): Promise<void> {
  // `fired` is a jsonb ARRAY, so it goes to Postgres as a JSON STRING: node-pg
  // renders a JS array as a Postgres array literal ({}), which jsonb rejects,
  // and this insert swallows its own errors — the write would have failed
  // silently and every print would have kept announcing itself. The column's
  // write type is `string`, so forgetting this is a compile error rather than
  // something lint:jsonb-array-writes has to catch (and it could not have
  // caught it here: the value arrives through a parameter, not as a literal at
  // `.values(`).
  const { fired, ...rest } = v;
  const row = { ...rest, ...(fired === undefined ? {} : { fired: JSON.stringify(fired) }) };
  await db
    .insertInto("digifab_print_rule_state")
    .values({ rule_id, serial, ...row })
    .onConflict((oc) => oc.columns(["rule_id", "serial"]).doUpdateSet(row))
    .execute()
    .catch(() => {});
}


// ── the print-update rules as a reader of the camera feed ────────────────────
export const PRINT_UPDATE_READER_ID = "print-updates";
/** A rule's photo is the feed's current picture; a minute old is fresh enough for a progress post. */
export const PRINT_UPDATE_PICTURE_SEC = 60;

/** Does an enabled rule with a photo cover this printer, however it names its printers (all, one, a tag, a family)? */
async function photoRuleCovers(db: Kysely<DigifabDB>, connId: string, deviceId: string): Promise<boolean> {
  const rules = await db
    .selectFrom("digifab_print_rules as r")
    .innerJoin("digifab_channels as c", "c.id", "r.channel_id")
    .select(["r.scope_type", "r.scope_value", "r.message"])
    .where("r.enabled", "=", true)
    .where("c.enabled", "=", true)
    .execute()
    .catch(() => []);
  const me = `${connId}:${deviceId}`;
  let traits: PrinterTraits | null = null;
  for (const r of rules) {
    if (((r.message ?? {}) as RuleMessage).photo === false) continue;
    if (r.scope_type === "tag" || r.scope_type === "family") traits ??= await printerTraits(db, connId, deviceId);
    if (scopeMatches(r.scope_type, r.scope_value, me, traits ?? { tags: [], family: [] })) return true;
  }
  return false;
}

/** The print-update rules as the feed's second reader. They want a picture while a rule that posts a photo
 *  covers the printer, so a post carries the same picture the failure watch scored. A printer whose
 *  telemetry the Bambu pump already feeds the rules keeps that path; every other printer's rules are fed
 *  here, from the feed's look at the printer, so a Klipper, Duet, PrusaLink or OctoPrint printer posts too. */
export function printUpdateReader(): CameraReader {
  const pumpFed = async (orgId: string, connId: string) => (await platform().devices.connections().get(orgId, connId).catch(() => null))?.type === "bambu";
  const evaluate = async (db: Kysely<DigifabDB>, orgId: string, connId: string, deviceId: string, prevState: string | null, print: import("./camera/camera-feed.js").FeedPrint, printKey: string | null) => {
    if (await pumpFed(orgId, connId)) return;
    await evaluatePrintRules(db, orgId, connId, deviceId, {
      deviceName: print.name ?? deviceId, state: print.state, prevState, percent: print.percent, layer: print.layer, total_layers: print.totalLayers,
      remaining_min: print.remainingMin, model: print.file, nozzle: print.nozzle, bed: print.bed, jobKey: printKey,
    });
  };
  return {
    id: PRINT_UPDATE_READER_ID,
    wantsEvery: async (db, _orgId, connId, deviceId) => ((await photoRuleCovers(db, connId, deviceId)) ? PRINT_UPDATE_PICTURE_SEC : null),
    accept: (db, picture) => evaluate(db, picture.orgId, picture.connId, picture.deviceId, "printing", picture.print, picture.printKey),
    stateObserved: (db, c) => evaluate(db, c.orgId, c.connId, c.deviceId, c.prev, c.print, c.printKey),
  };
}
