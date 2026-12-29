import { capturePublicFields, publicCalendarEvents } from "@cobblr/platform-contract/public-field-publication";
// Workspace calendar — platform-level (like public surfaces), not a module:
// the aggregation + feed are cross-cutting kernel infra, while the dated
// EVENTS are contributed by modules via platform().calendar.registerSource.
//
//   GET  /orgs/:slug/calendar/events?from=&to=   authed — merged events
//   GET  /orgs/:slug/calendar/feed               authed — feed config + URL
//   PUT  /orgs/:slug/calendar/feed               authed (owner/admin) — enable/disable
//   POST /orgs/:slug/calendar/feed/rotate        authed (owner/admin) — new token
//
//   GET  /calendar/:token.ics                    PUBLIC, no auth — iCal feed
//
// The iCal feed doubles as the Google-Calendar integration: paste the .ics
// URL into Google Calendar's "From URL" and it subscribes — no OAuth.

import { productName } from "../platform/product-name.js";
import { Router } from "express";
import { z } from "zod";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { parsePersonalFeedToken, personalFeedToken } from "../platform/calendar-feed-token.js";
import { requireAuth } from "../auth/middleware.js";
import { requireRole } from "../auth/capability.js";
import { CALENDAR_FEED_MANAGERS } from "@cobblr/platform-contract/org-roles";
import { withTenant } from "../middleware/tenant.js";
import { meta } from "../db/meta.js";
import * as calendar from "../platform/calendar-registry.js";
import { buildICS } from "../platform/ical.js";
import { recordAddressForEntity } from "../platform/entities.js";
import { answerIsNotKept } from "@cobblr/platform-contract/write-answers";

// ── authed, org-scoped ────────────────────────────────────────────────
export const calendarOrgRouter = Router({ mergeParams: true });

function newToken(): string {
  return randomBytes(24).toString("base64url");
}

function shiftISO(days: number): string {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

calendarOrgRouter.get(
  "/:slug/calendar/events",
  requireAuth,
  withTenant,
  async (req, res, next) => {
    try {
      const from = typeof req.query.from === "string" ? req.query.from : shiftISO(-31);
      const to = typeof req.query.to === "string" ? req.query.to : shiftISO(366);
      const events = await calendar.collect(req.tenant!.org.id, from, to);
      const portal = req.tenant!.role === "guest" ? await meta.selectFrom("orgs").select("portal_published_fields").where("id", "=", req.tenant!.org.id).executeTakeFirst() : null;
      const items = req.tenant!.role === "guest" ? publicCalendarEvents(events, portal?.portal_published_fields) : events;
      res.json({ items, from, to });
    } catch (err) {
      next(err);
    }
  },
);

calendarOrgRouter.get(
  "/:slug/calendar/reminders", requireAuth, withTenant,
  async (req, res, next) => {
    try {
      const row = await meta.selectFrom("orgs").select("warranty_reminders")
        .where("id", "=", req.tenant!.org.id).executeTakeFirstOrThrow();
      res.json({ enabled: row.warranty_reminders });
    } catch (err) { next(err); }
  },
);

// AI-REACH: workspace-wide reminders are an owner's choice on the calendar.
calendarOrgRouter.put(
  "/:slug/calendar/reminders", requireAuth, withTenant,
  async (req, res, next) => {
    try {
      if (!requireRole(req, res, ...CALENDAR_FEED_MANAGERS)) return;
      const parsed = z.object({ enabled: z.boolean() }).safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: { code: "invalid_body", message: "Choose whether warranty reminders are on." } });
        return;
      }
      await meta.updateTable("orgs").set({ warranty_reminders: parsed.data.enabled })
        .where("id", "=", req.tenant!.org.id).execute();
      res.json(parsed.data);
    } catch (err) { next(err); }
  },
);

function feedUrl(req: { protocol: string; get(h: string): string | undefined }, token: string): string {
  // HOST-OK: the feed URL is answered to the person who asked, for their own calendar app.
  const host = req.get("host") ?? "localhost";
  return `${req.protocol}://${host}/api/v1/calendar/${token}.ics`;
}

calendarOrgRouter.get(
  "/:slug/calendar/feed",
  requireAuth,
  withTenant,
  async (req, res, next) => {
    try {
      const row = await meta
        .selectFrom("calendar_feeds")
        .select(["token", "enabled"])
        .where("org_id", "=", req.tenant!.org.id)
        .executeTakeFirst();
      res.json({
        enabled: row?.enabled ?? false,
        token: null,
        url: row ? feedUrl(req, personalFeedToken(req.tenant!.org.id, req.session!.id, row.token)) : null,
      });
    } catch (err) {
      next(err);
    }
  },
);

// AI-REACH: a subscribe-by-link feed of what is in this workspace. The link is
// the credential, and handing one out is a person's decision.
calendarOrgRouter.put(
  "/:slug/calendar/feed",
  requireAuth,
  withTenant,
  async (req, res, next) => {
    try {
      if (!requireRole(req, res, ...CALENDAR_FEED_MANAGERS)) return;
      const parsed = z.object({ enabled: z.boolean() }).safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: { code: "invalid_body", message: "enabled required" } });
        return;
      }
      const orgId = req.tenant!.org.id;
      const existing = await meta
        .selectFrom("calendar_feeds")
        .select(["token"])
        .where("org_id", "=", orgId)
        .executeTakeFirst();
      const token = existing?.token ?? newToken();
      await meta
        .insertInto("calendar_feeds")
        .values({ org_id: orgId, token, enabled: parsed.data.enabled, published_fields: await capturePublicFields(orgId) })
        .onConflict((oc) =>
          oc.column("org_id").doUpdateSet({ enabled: parsed.data.enabled, updated_at: new Date() }),
        )
        .execute();
      answerIsNotKept(res);
      res.json({ enabled: parsed.data.enabled, token: null, url: feedUrl(req, personalFeedToken(orgId, req.session!.id, token)) });
    } catch (err) {
      next(err);
    }
  },
);

// AI-REACH: rotating that link REVOKES every calendar already subscribed to it.
// Nothing in the workspace shows that it broke; the phone just stops updating.
calendarOrgRouter.post(
  "/:slug/calendar/feed/rotate",
  requireAuth,
  withTenant,
  async (req, res, next) => {
    try {
      if (!requireRole(req, res, ...CALENDAR_FEED_MANAGERS)) return;
      const orgId = req.tenant!.org.id;
      const token = newToken();
      await meta
        .insertInto("calendar_feeds")
        .values({ org_id: orgId, token, enabled: true, published_fields: await capturePublicFields(orgId) })
        .onConflict((oc) =>
          oc.column("org_id").doUpdateSet({ token, updated_at: new Date() }),
        )
        .execute();
      answerIsNotKept(res);
      res.json({ token: null, url: feedUrl(req, personalFeedToken(orgId, req.session!.id, token)), enabled: true });
    } catch (err) {
      next(err);
    }
  },
);

// ── public, no auth ───────────────────────────────────────────────────
export const calendarPublicRouter = Router();

calendarPublicRouter.get("/:token", async (req, res, next) => {
  try {
    // The handed-out URL ends in `.ics`; the param captures "<token>.ics".
    const token = req.params.token.replace(/\.ics$/i, "");
    const personal = parsePersonalFeedToken(token);
    const feed = personal
      ? await meta.selectFrom("calendar_feeds").select(["org_id", "enabled", "token", "published_fields"]).where("org_id", "=", personal.orgId).executeTakeFirst()
      : await meta.selectFrom("calendar_feeds").select(["org_id", "enabled", "token", "published_fields"]).where("token", "=", token).executeTakeFirst();
    let signed = !personal;
    if (feed && personal) {
      const want = Buffer.from(personalFeedToken(personal.orgId, personal.userId, feed.token));
      const got = Buffer.from(token);
      const member = await meta.selectFrom("org_memberships").select("user_id").where("org_id", "=", personal.orgId).where("user_id", "=", personal.userId).executeTakeFirst();
      signed = want.length === got.length && timingSafeEqual(want, got) && !!member;
    }
    if (!feed || !feed.enabled || !signed) {
      res.status(404).type("text/plain").send("Calendar feed not found or disabled.");
      return;
    }
    // Look back a month, forward a year — enough for a subscription to show
    // recent history + everything coming up.
    const from = shiftISO(-31);
    const to = shiftISO(366);
    const events = publicCalendarEvents(await calendar.collect(feed.org_id, from, to), feed.published_fields);
    const addressed = await Promise.all(
      events.map(async (event) => {
        if (!event.entityModule || !event.entityType || !event.entityId) return event;
        const detailUrl = await recordAddressForEntity(feed.org_id, `${event.entityModule}:${event.entityType}`, event.entityId).catch(() => undefined);
        return detailUrl ? { ...event, detailUrl } : event;
      }),
    );
    const ics = buildICS(addressed, { name: productName(), origin: new URL(feedUrl(req, "x")).origin });
    res
      .status(200)
      .type("text/calendar; charset=utf-8")
      .set("Content-Disposition", 'inline; filename="cobblr.ics"')
      .set("Cache-Control", "public, max-age=900")
      .send(ics);
  } catch (err) {
    next(err);
  }
});
