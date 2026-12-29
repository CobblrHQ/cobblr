// Boot-time env validation. Anything not declared here is treated as
// missing; anything malformed crashes the process at startup rather
// than mysteriously at request time.

import { parseSendCaps } from "./platform/channel-send-cap-rule.js";
import { destinationsProblem } from "./platform/cloud.js";
import { publicBaseUrl } from "@cobblr/platform-contract/public-url";
import { z } from "zod";
import { devModeRefusal } from "./platform/dev-mode.js";
import { weakSecretReasons } from "./env-secret-guard.js";
import { parsePreviousKeys } from "./db/sealing.js";

const Schema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  // Deploy-environment LABEL (staging vs production), surfaced on /healthz so
  // the web can tint the navbar + show a chip. Distinct from NODE_ENV, which
  // is "production" on BOTH staging and prod. Compose passes ${COBBLR_ENV:-},
  // i.e. an empty string when unset — callers must treat "" as unset (use ||).
  COBBLR_ENV: z.string().optional(),
  // The product this server is, in the words its people read: emails, push
  // titles, refusals: a second product's own name on its server (#6815). Unset or
  // empty is Cobblr; platform/product-name.ts reads it.
  COBBLR_PRODUCT_NAME: z.string().optional(),
  // Name of another deployment that SHARES this database and deliberately
  // tracks a newer build (the canary channel). Set only on the stack that is
  // pinned BEHIND one; it turns the downgrade detector's alarm into an expected
  // info line so the real alarm stays meaningful. Compose passes ${VAR:-} as an
  // empty string, so readers must treat "" as unset.
  // See docs/design-decisions/canary-channel.md.
  COBBLR_SHARED_DB_PEER: z.string().optional(),
  API_PORT: z.coerce.number().int().positive().default(4000),

  // Set by the Windows service wrapper (deploy/windows), never by hand: Windows has no SIGTERM a
  // service can send, so closing the api's stdin is how it asks for the same graceful stop.
  COBBLR_STOP_ON_STDIN_CLOSE: z
    .preprocess((v) => (v === "" ? undefined : v), z.enum(["true", "false"]).default("false"))
    .transform((v) => v === "true"),

  // Postgres connections. SUPERUSER is only used for tenant
  // provisioning (CREATE DATABASE / CREATE USER) — keep it separate
  // from the per-tenant connections. Required now that signup
  // actually provisions a tenant DB.
  DATABASE_URL: z.string().min(1),
  SUPERUSER_DATABASE_URL: z.string().min(1),
  // TEST-ONLY: enable the pre-provisioned org POOL — signupFreshOrg checks out a
  // ready org instead of provisioning (~63% of CI runtime). Set ONLY in ci.yml /
  // the test rig; NEVER in prod (it registers a token-minting route + a bake).
  // See api/src/db/test-org-pool.ts.
  COBBLR_TEST_ORG_POOL: z.string().optional(),
  // Boot-time bake size (the PoC / in-job path). An offline image/tarball bake
  // sets its own size; this is the fallback when the pool starts empty.
  COBBLR_TEST_ORG_POOL_SIZE: z.coerce.number().int().positive().optional(),
  // HARNESS and STAGING only: deliver a recorded .eml to a workspace through the Email Worker's ingest
  // (platform/email-delivery-door.ts, which refuses it on a node with an inbound secret or a request guard).
  // DEVELOPMENT ONLY: the one switch for behaviour that exists to make development easy (a reset or
  // signup token returned in the response, signup open by default, no rate limits, full error text).
  // NODE_ENV opens none of it. Refused at boot on a production, staging or hosted server and on one
  // whose public address is not on this machine (platform/dev-mode.ts). The documented self-host
  // paths never set it.
  COBBLR_DEV_TOKENS: z
    .preprocess((v) => (v === "" ? undefined : v), z.enum(["true", "false"]).default("false"))
    .transform((v) => v === "true"),
  COBBLR_EMAIL_DELIVERY_DOOR: z
    .preprocess((v) => (v === "" ? undefined : v), z.enum(["true", "false"]).default("false"))
    .transform((v) => v === "true"),

  // A new workspace's database is a copy of one kept migrated, rather than every migration run on
  // an empty one (db/workspace-template.ts, #5443). Off by default; phase 1 is CI's test api only.
  WORKSPACE_TEMPLATE: z
    .preprocess((v) => (v === "" ? undefined : v), z.enum(["true", "false"]).default("false"))
    .transform((v) => v === "true"),

  // HARNESS-ONLY: a stack that walks many specs at once from one address (the nightly walk) turns
  // the per-address sign-in and signup limits off. A production node refuses to boot with it
  // (platform/ip-limiter.ts reads it, and refuses there).
  COBBLR_IP_LIMITS_OFF: z
    .preprocess((v) => (v === "" ? undefined : v), z.enum(["true", "false"]).default("false"))
    .transform((v) => v === "true"),

  // Auth & secrets. In production a dev/placeholder value is refused at boot
  // by assertNoDevSecretsInProd (below) — not just length-checked here.
  JWT_SECRET: z.string().min(16),
  SESSION_TTL_DAYS: z.coerce.number().int().positive().default(30),
  TENANT_CREDS_ENCRYPTION_KEY: z.string().min(16),
  // Keys that only open: the ones TENANT_CREDS_ENCRYPTION_KEY replaced, until
  // nothing is sealed with them (node dist/tools/rotate-tenant-creds-key.js
  // --status). Comma separated, or a JSON list.
  TENANT_CREDS_PREVIOUS_KEYS: z.string().optional().transform((v, ctx) => {
    try {
      return parsePreviousKeys(v);
    } catch (err) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: (err as Error).message });
      return z.NEVER;
    }
  }),

  // FIPS mode (docs/operations/FIPS.md). PREPARE writes the approved formats
  // while the older ones still work; MODE turns OpenSSL's FIPS provider on and
  // refuses to boot without it.
  COBBLR_FIPS_PREPARE: z
    .preprocess((v) => (v === "" ? undefined : v), z.enum(["true", "false"]).default("false"))
    .transform((v) => v === "true"),
  COBBLR_FIPS_MODE: z
    .preprocess((v) => (v === "" ? undefined : v), z.enum(["true", "false"]).default("false"))
    .transform((v) => v === "true"),

  // Web Push (#5267). Unset (the default, a self-hosted box): the instance
  // makes its own VAPID key pair on first boot and keeps it, so push works
  // with no account and no cost. A hosted instance may give its pair instead:
  // the public key here and the private key in a file (token-file pattern,
  // never the private key itself in the environment). VAPID_SUBJECT is who
  // the push services contact (mailto: or https:), default the public URL.
  VAPID_PUBLIC_KEY: z.string().optional(),
  VAPID_PRIVATE_KEY_FILE: z.string().optional(),
  VAPID_SUBJECT: z.string().optional(),

  // Backup destinations (Phase C) — all optional.
  //  • BACKUP_FS_ROOT — root dir for the filesystem destination driver
  //    (a NAS bind-mount, etc.). Defaults to a backups folder inside
  //    COBBLR_FILES_ROOT; refused when it is not on a mounted volume.
  //  • GOOGLE_OAUTH_* — a Google Cloud OAuth app, required to enable the
  //    Google Drive destination. Unset → the Drive driver is unavailable.
  BACKUP_FS_ROOT: z.string().optional(),

  // Audit-log retention window in days. UNSET (default) = keep every row
  // forever (the original behaviour, right for a personal box). Set on a
  // public host to bound the table; the daily retention sweep prunes
  // rows past the window (platform/retention.ts).
  ACTIVITY_LOG_RETENTION_DAYS: z.coerce.number().int().positive().optional(),
  GOOGLE_OAUTH_CLIENT_ID: z.string().optional(),
  GOOGLE_OAUTH_CLIENT_SECRET: z.string().optional(),
  GOOGLE_OAUTH_REDIRECT_URL: z.string().optional(),
  // Google endpoint overrides — default to the real Google URLs; pointed
  // elsewhere only by tests (a stub OAuth server).
  GOOGLE_OAUTH_AUTH_URL: z.string().optional(),
  GOOGLE_OAUTH_TOKEN_URL: z.string().optional(),
  // OAuth broker (Path B in docs/operations/google-drive-backup-setup.md).
  //  • BACKUP_OAUTH_BROKER_URL — a Cobblr instance (that HAS Google creds)
  //    to broker the Drive connect, so THIS instance needs no Google app.
  //  • BACKUP_BROKER_SHARED_SECRET — set on the BROKER to gate who it brokers
  //    for, and on each CLIENT to authenticate to that broker (must match).
  BACKUP_OAUTH_BROKER_URL: z.string().optional(),
  // Addresses on this server itself (host or host:port, comma-separated) that
  // a webhook or connector address typed by an admin may reach on a self-host.
  // Empty: loopback is refused like the cloud metadata address.
  EGRESS_ALLOW_LOCAL: z.string().optional(),
  BACKUP_BROKER_SHARED_SECRET: z.string().optional(),

  // Comma-separated allowlist of CORS origins, e.g.
  //   "https://cobblr.example.com,https://cobblr.example.org"
  // Default in dev is "*" (any origin) — the previous behavior. In
  // production this MUST be set to the workspace's public hostname(s)
  // or CORS rejects every browser request. See docs/operations/PRODUCTION_DEPLOY.md.
  CORS_ALLOWED_ORIGINS: z.string().optional(),

  // Comma-separated list of emails for users with platform-operator
  // privileges (the "super-admin" role). These users see the
  // /super-admin/* surface — cross-workspace dashboards for the
  // person hosting Cobblr (e.g. the author running the workshop server +
  // hosting a friend's club). Per-workspace owners + admins are
  // unchanged; this is a SEPARATE tier above them.
  // Empty / unset → no super-admins (single-tenant deploy where the
  // workspace owner is also the host operator).
  SUPERADMIN_EMAILS: z.string().optional(),

  // Instance-level kill-switch for ALL built-in LLM features. When
  // false, platform().ai.invoke() refuses every call regardless of
  // per-workspace provider config — AI features degrade exactly as
  // they do with no provider (the ai:false path). Default true.
  // A self-hoster who wants a guaranteed no-outbound-LLM deployment
  // sets this false; it's the operator's hard floor, above any
  // per-workspace BYO-key config. (Per-customer / paid-inference
  // entitlement is a SEPARATE hosted-only layer — see
  // business-models/docs/09; it is NOT in the open core.)
  COBBLR_AI_ENABLED: z
    .enum(["true", "false"])
    .default("true")
    .transform((v) => v === "true"),

  // Keeping photos of filed items as internal examples (#3769 step 3). Off
  // until the updated terms ship and the owner says go after a legal check:
  // while off, the Your account setting is hidden and nothing can be set.
  COBBLR_PHOTO_OBSERVATIONS: z
    .preprocess((v) => (v === "" ? undefined : v), z.enum(["true", "false"]).default("false"))
    .transform((v) => v === "true"),

  // Reading a store's own order page (a Shopify "View order" link kept from
  // the order email) on a schedule, for each line's tracking (#5461). Off
  // keeps every link but reads none. Off by default in code: a hosted
  // instance reads every user's stores from one address, and a store that
  // bans it bans everyone there, so each deploy says it explicitly (the
  // self-host compose files say true). Read by Purchases as the raw string,
  // which this parse has already held to "true" or "false".
  COBBLR_ORDER_PAGE_READS: z
    .preprocess((v) => (v === "" ? undefined : v), z.enum(["true", "false"]).default("false"))
    .transform((v) => v === "true"),

  // Drop `maturity: "experimental"` modules at load (public / trial deploys
  // set this; self-host default is off so an install is never surprised by a
  // module vanishing). Validated here because the loader used to read it raw
  // from process.env — a typo ("True", "1", a misspelled name) silently meant
  // "experimental modules ON", the exact miss this schema exists to stop.
  // Preprocess: compose passes ${VAR:-} as an EMPTY STRING when unset, which
  // must read as "unset", not as an enum violation that crashes boot.
  COBBLR_DISABLE_EXPERIMENTAL_MODULES: z
    .preprocess((v) => (v === "" ? undefined : v), z.enum(["true", "false"]).default("false"))
    .transform((v) => v === "true"),

  // Modules this server never loads, by name, comma separated. Empty for a
  // self-host install. A trial server (COBBLR_TIER=trial) also keeps
  // digifab out on its own (keptOutByServer in modules/loader.ts),
  // because strangers there could point it at machines.
  COBBLR_DISABLE_MODULES: z.string().optional(),

  // ── try / trial tier ─────────────────────────────────────────────────────
  // COBBLR_TIER=trial turns this instance into the locked-down "try" tier
  // (try.cobblr.xyz): a restricted default-module set (no AI/authoring/devices/
  // integrations/public-surfaces), a single-workspace entitlement cap, and a
  // trial_expires_at stamp on every new workspace. Unset = a normal instance
  // (prod, staging, self-host) — none of the trial behaviour runs. Pair with
  // COBBLR_HOSTED=true (strict egress) and COBBLR_AI_ENABLED=false.
  // See docs/design-decisions/try-instance.md.
  COBBLR_TIER: z.enum(["trial"]).optional(),
  // Days until a trial workspace's expiry stamp. Reaping itself is DEFERRED —
  // the stamp is set at signup, but nothing sweeps until the reaper is added.
  TRY_TTL_DAYS: z.coerce.number().int().positive().default(30),
  // How much of her own files a trial workspace may hold, in MB (#3753): enough
  // to try the Files page and a few patterns, never enough to be free hosting.
  // A demo unlocked for files.upload is uncapped. 0 means no uploads at all.
  COBBLR_TRIAL_UPLOAD_CAP_MB: z.coerce.number().int().min(0).default(100),
  // How big one PDF or design file (STEP, STL, 3MF, gcode, DXF, SVG) may be,
  // in MB. Every other file is 25 MB everywhere. Self-hosted: 200. A deployment
  // behind a proxy with a smaller request cap sets it under that cap, so a
  // refusal names this deployment's real number instead of the proxy cutting
  // the upload off (the hosted app and try: 100, Cloudflare's request limit).
  COBBLR_UPLOAD_DESIGN_MAX_MB: z.coerce.number().int().min(25).max(1024).default(200),

  COBBLR_SERVER_BRIDGE_ENABLED: z.enum(["true", "false"]).default("false").transform(value => value === "true"),
  COBBLR_SERVER_BRIDGE_DIR: z.string().default(""),
  COBBLR_SERVER_BRIDGE_CACHE_DIR: z.string().default(""),
  COBBLR_SERVER_BRIDGE_ORIGIN: z.string().default(""),

  // ── auth email: who sends ─────────────────────────────────────────────────
  // A sender configured here (COBBLR_AUTH_EMAIL_PROVIDER, core's own) is not
  // replaced by one an overlay registers later, unless this says so. On
  // 2026-10-10 staging's configured catcher was silently replaced by the cloud's
  // real SMTP, because the last registration won. An instance that runs both on
  // purpose (app.cobblr.xyz keeps the managed sender) sets it to true.
  COBBLR_AUTH_EMAIL_ALLOW_OVERRIDE: z
    .enum(["true", "false"])
    .default("false")
    .transform((v) => v === "true"),

  // ── the no-account sandbox (docs/design-decisions/try-sandbox.md) ──────────
  // OFF unless COBBLR_TRY_SANDBOX=true, so prod / staging / self-host never
  // hand out an anonymous workspace even if the other keys drift in. An enum,
  // not z.coerce.boolean(): that read "false" as ON, because Boolean("false")
  // is true, and the self-hoster who set it explicitly got a sandbox handed
  // out (#3303). A wrong value now refuses boot by name.
  COBBLR_TRY_SANDBOX: z
    .enum(["true", "false"])
    .default("false")
    .transform((v) => v === "true"),
  /** How long a sandbox lives. Minutes, not days: this is the whole point. */
  TRY_SANDBOX_TTL_MINUTES: z.coerce.number().int().positive().default(60),
  /** After the hour, how long a frozen sandbox is held so the person can
   *  still keep it (the ending page's first door, #3254). It answers 410 on
   *  every workspace route from the minute; only the keep route works. 0 =
   *  deleted at the hour, as before. The owner approved 24 (2026-09-20). */
  TRY_SANDBOX_DECISION_HOURS: z.coerce.number().int().min(0).default(24),
  /** Refuse to provision past this many LIVE sandboxes. The control that
   *  protects the box whatever the rate limits miss — db-per-tenant means every
   *  sandbox is a real Postgres database. */
  TRY_SANDBOX_MAX_LIVE: z.coerce.number().int().positive().default(100),
  TRY_SANDBOX_MAX_PER_IP_PER_HOUR: z.coerce.number().int().positive().default(2),
  TRY_SANDBOX_MAX_PER_HOUR: z.coerce.number().int().positive().default(60),
  /** What one workspace may send people in an hour, through the People and
   *  Email screens and the assistant alike (platform/send-limits.ts, #6528):
   *  invites that email someone, hand-offs of a person's things, and test
   *  emails. A hosted workspace must not be a way to mail strangers. */
  // Seconds between one-line memory breakdowns in the log ([memory] rss, heap, external, array buffers, open
  // tenant pools). Unset or empty: off. The nightly tour sets it: its api died at 3.7 GB in a 6.5 GB job three
  // nights running and its RSS alone could not say heap from native (#6772).
  COBBLR_MEMORY_LOG_S: z.preprocess((v) => (v === "" ? undefined : v), z.coerce.number().int().positive().optional()),
  INVITES_PER_HOUR: z.preprocess((v) => (v === "" ? undefined : v), z.coerce.number().int().positive().default(20)),
  HAND_OFFS_PER_HOUR: z.preprocess((v) => (v === "" ? undefined : v), z.coerce.number().int().positive().default(20)),
  SALES_DOCUMENT_EMAILS_PER_HOUR: z.preprocess((v) => (v === "" ? undefined : v), z.coerce.number().int().positive().default(20)),
  TEST_EMAILS_PER_HOUR: z.preprocess((v) => (v === "" ? undefined : v), z.coerce.number().int().positive().default(5)),
  /** Sends per person per notification channel per hour, over the defaults in
   *  platform/channel-send-cap-rule.ts, e.g. "webhook=300,email=20" (#6908).
   *  Over it, notices wait for that channel's next digest. A value that cannot
   *  be read refuses boot. */
  NOTIFY_SEND_CAP_PER_HOUR: z
    .string()
    .optional()
    .superRefine((v, ctx) => {
      try {
        parseSendCaps(v);
      } catch (e) {
        ctx.addIssue({ code: "custom", message: (e as Error).message });
      }
    }),
  /** How often expired sandboxes are swept. Minutes, unlike the trial reaper's
   *  6h: an hour-long sandbox that lingers for six is not an hour-long one. */
  TRY_SANDBOX_REAP_INTERVAL_MS: z.coerce.number().int().positive().default(300_000),
  /** Blueprint seeded into a fresh sandbox, by name (files live in
   *  deploy/seeds/). Empty = an empty workspace, which is a poor first
   *  impression and is not the default. */
  TRY_SANDBOX_SEED: z.string().default("household"),
  //  • TRY_SANDBOX_POOL — how many finished sandboxes to keep waiting. 0 is off
  //    and everything is built on demand. Above 0, arriving is instant and the
  //    book covers are already there instead of filling in while somebody
  //    watches. Each one is a real database, so it counts against MAX_LIVE.
  TRY_SANDBOX_POOL: z.coerce.number().int().nonnegative().default(0),
  TRY_SANDBOX_POOL_INTERVAL_MS: z.coerce.number().int().positive().default(20_000),
  //  • TRY_SANDBOX_POOL_MAX_AGE_MINUTES — how long a finished sandbox may wait
  //    before it is thrown away unclaimed. The seed dates its kitchen relative
  //    to the day it was built, so a sandbox that waited a week hands a visitor
  //    a fridge that has drifted a week: on 2026-09-12 a first screen read six
  //    overdue groceries. Six hours keeps every date within the day.
  TRY_SANDBOX_POOL_MAX_AGE_MINUTES: z.coerce.number().int().positive().default(360),
  //  • TRY_SANDBOX_EXPORT_DAYS — how long the ONE file a visitor asked us to
  //    email them survives. Their database still dies on the hour; this is the
  //    export artifact only, and only for somebody who gave an address. Kept
  //    short because it is somebody's work sitting on our disk after they have
  //    gone, and long enough to survive a weekend.
  TRY_SANDBOX_EXPORT_DAYS: z.coerce.number().int().positive().default(7),
  //  • TRY_SANDBOX_TRIAL_DAYS — how long a KEPT sandbox stays, as a trial on
  //    this box. Ours to set, not the visitor's to pick: the keep route
  //    ignores any length a client sends, and the web says this number back
  //    in words. Two weeks by the owner's call (2026-09-24).
  TRY_SANDBOX_TRIAL_DAYS: z.coerce.number().int().positive().default(14),
  //  • The two ways to carry on, shown in the take-your-work modal and mirrored
  //    in the email. UNSET BY DEFAULT and each shown only when configured: a
  //    self-hosted Cobblr has no business advertising somebody else's hosted
  //    service, and baking one deployment's hostname into the product is what
  //    the instance-identity lint exists to stop. The box that hands out
  //    sandboxes sets both.
  COBBLR_SELFHOST_DOCS_URL: z.string().default(""),
  COBBLR_CLOUD_SIGNUP_URL: z.string().default(""),
  // The Cobblr cloud, read through platform/cloud.ts (#4737): every share,
  // hand-over or move to the cloud goes there. Unset is the default cloud.
  COBBLR_CLOUD_URL: z.string().default(""),
  // The invite dialog's "Where is their Cobblr?": "Label=https://address,..."
  // in order, or "self". Unset: this Cobblr and the cloud (the cloud: itself).
  // A destination that is neither this Cobblr nor a trusted peer refuses boot.
  COBBLR_SHARE_INVITE_DESTINATIONS: z.string().default(""),
  // Features the operator turns off on this instance, comma-separated
  // (e.g. "suggestions.tidy"), never a hostname written into the product.
  COBBLR_FEATURES_OFF: z.string().default(""),
  // The instance's own OpenID Connect provider, for a first boot with no UI
  // (Super admin → Sign-in sets the rest). All three, or none.
  COBBLR_OIDC_ISSUER: z.string().default(""),
  COBBLR_OIDC_CLIENT_ID: z.string().default(""),
  COBBLR_OIDC_CLIENT_SECRET: z.string().default(""),
  COBBLR_OIDC_NAME: z.string().default(""),
  COBBLR_OIDC_SLUG: z.string().default(""),
  // Experimental features this site turns on, comma-separated (e.g.
  // "suggestions.tidy"). An experiment is off on every site that does not
  // name it here (platform/features.ts lists them).
  COBBLR_FEATURES_ON: z.string().default(""),
  // "Bring what I built" (the ending's third door, the trial replay). On the
  // box that hands out sandboxes, COBBLR_TRY_CARRY=true lights the door: the
  // person keeps their trial, gets a carry token, and leaves for the cloud
  // URL's own /carry page. Off by default because the door promises the other
  // side can replay, which only the operator knows. An enum, per #3303.
  COBBLR_TRY_CARRY: z
    .enum(["true", "false"])
    .default("false")
    .transform((v) => v === "true"),
  // On the box that RECEIVES a carry: the origins it will read a trial from,
  // comma-separated (e.g. the demo box's public URL). The page hands the
  // server a `from=` address, and the server fetches only one listed here,
  // so that address can never point it anywhere else. Empty = no carry is
  // accepted at all.
  COBBLR_CARRY_SOURCES: z.string().default(""),
  // How many days before a trial's expiry to send the humane heads-up warning
  // email (the reaper's warn -> grace -> delete lifecycle). Only consulted when
  // COBBLR_TRIAL_REAP=dry|live; a workspace is never deleted until it was warned
  // at least (COBBLR_TRIAL_REAP_GRACE_DAYS) days ago. Default 7. Read via the
  // reaper's own fail-safe helper (platform/reap-trials.ts reapWarnDays).
  COBBLR_TRIAL_REAP_WARN_DAYS: z.coerce.number().int().positive().default(7),
  // Comma-separated module names withheld on the trial tier (only read when
  // COBBLR_TIER=trial). This is INSTANCE POLICY, not kernel code — the kernel
  // never hardcodes a module name (module-isolation lint). The `try` box sets:
  //   COBBLR_TRIAL_DENY_MODULES=core-ai,core-authoring,core-devices,core-integrations,core-public-surfaces
  // Belt-and-suspenders: COBBLR_AI_ENABLED=false + COBBLR_HOSTED=true mean a
  // missing entry still can't turn AI or SSRF on. See platform/trial.ts.
  COBBLR_TRIAL_DENY_MODULES: z.string().optional(),
  // ── signup abuse guards (no-op unless set; the try box turns them on) ──
  // Captcha: provider + secret enable server-side verify (platform/captcha.ts).
  // The SITE key is public and delivered to the web at runtime via /auth/config
  // (so the shared web image carries no baked-in key). Secret stays server-side.
  COBBLR_CAPTCHA_PROVIDER: z.enum(["turnstile"]).optional(),
  COBBLR_CAPTCHA_SECRET: z.string().optional(),
  COBBLR_CAPTCHA_SITE_KEY: z.string().optional(),
  // Operator-issued secret that lets ONE designated automated reviewer past the
  // captcha, presented in the x-cobblr-captcha-review header. Unset = no such
  // door. See platform/captcha.ts for why it exists and what it does not skip.
  COBBLR_CAPTCHA_REVIEW_TOKEN: z.string().optional(),
  // "true" rejects signups from known disposable-email providers.
  COBBLR_BLOCK_DISPOSABLE_EMAILS: z.string().optional(),
  // "true" requires a verified email before login succeeds (needs a real SMTP
  // sender configured, COBBLR_AUTH_EMAIL_PROVIDER). The try box sets it.
  COBBLR_REQUIRE_EMAIL_VERIFY: z.string().optional(),
  /** Self-host, kiosk and demo installs (#6910): an admin may add an account
   *  with a username and no email. Nothing is ever sent to it (its address is
   *  on the reserved .invalid domain), so a forgotten password is reset by an
   *  admin on People. Off by default; a value other than true or false
   *  refuses boot. */
  COBBLR_USERNAME_ONLY_ACCOUNTS: z
    .preprocess((v) => (v === "" ? undefined : v), z.enum(["true", "false"]).default("false"))
    .transform((v) => v === "true"),

  // Central identity federation (Slice 3). ALL optional — unset = this surface
  // owns its own accounts as before (no central identity, no behaviour change).
  //  • IDENTITY_URL — base URL of the central identity service (e.g.
  //    http://192.168.1.138:8790). Set = enable federation (JWKS verify + the
  //    boot backfill that links local users to global identities by email).
  //  • IDENTITY_ISSUER / IDENTITY_AUDIENCE — must match what the identity service
  //    signs (defaults mirror the service's own defaults).
  //  • IDENTITY_ADMIN_TOKEN — the identity service's admin token (gates
  //    POST /admin/backfill); required for the backfill pass to run.
  //  • COBBLR_DEPLOYMENT — this surface's stable id in the identity map
  //    (deployment_links), e.g. "try" or the hosted deployment. Defaults to COBBLR_ENV.
  //  • IDENTITY_PUBLIC_URL — the identity service as a BROWSER must reach it. Optional;
  //    defaults to IDENTITY_URL. These differ whenever the account service is reachable
  //    on a LAN address from the api but only over its public hostname from a visitor's
  //    browser, which is the normal hosted shape — and getting it wrong sends every
  //    visitor who clicks "Continue with your … account" to an address that does not
  //    resolve for them.
  IDENTITY_URL: z.string().optional(),
  IDENTITY_PUBLIC_URL: z.string().optional(),
  IDENTITY_ISSUER: z.string().default("cobblr-identity"),
  IDENTITY_AUDIENCE: z.string().default("cobblr"),
  IDENTITY_ADMIN_TOKEN: z.string().optional(),
  //  • IDENTITY_DEPLOYMENT_SECRET — this surface's shared secret with the identity
  //    service, presented when redeeming a sign-in code. Without it the hand-off is
  //    off and sign-in works exactly as it did before.
  IDENTITY_DEPLOYMENT_SECRET: z.string().optional(),
  //  • IDENTITY_NAME — what to call the account service on the sign-in button. Defaults
  //    to "Cobblr", which is right for cobblr.xyz and wrong for anyone federating with
  //    their own: the client is generic, so its label should be too.
  IDENTITY_NAME: z.string().optional(),
  //  • COBBLR_IDENTITY_AUTOPROVISION — "true" gives a central account that has no
  //    workspace here one, on first arrival, instead of turning it away. That is what
  //    an open surface (a trial box) wants and what a private one must not do, so it
  //    is per-deployment and off unless set.
  COBBLR_IDENTITY_AUTOPROVISION: z.string().optional(),
  COBBLR_DEPLOYMENT: z.string().optional(),

  // A PUBLIC demo instance: the shared login shown on, and pre-filled into, the
  // sign-in form. Setting these PUBLISHES that password to anyone who loads the
  // page - which is the point on a demo whose data is wiped on a timer, and
  // catastrophic anywhere else. Both must be set or the block is withheld
  // entirely; there is no half-configured state that leaks an address.
  // COBBLR_DEMO_SIGNIN_NOTE is optional free text under the credentials
  // ("Everything here resets every 15 minutes.").
  COBBLR_DEMO_SIGNIN_EMAIL: z.string().optional(),
  COBBLR_DEMO_SIGNIN_PASSWORD: z.string().optional(),
  COBBLR_DEMO_SIGNIN_NOTE: z.string().optional(),
});

/** Boot guard: in production, a dev/placeholder secret or DB password is a
 *  refuse-to-start condition, not a warning. Keeps the comment on JWT_SECRET
 *  honest — that guard used to be claimed but never implemented, and the
 *  shipped .env.example carried `dev-only-...` values that passed `min(16)`.
 *  The rule lives in env-secret-guard.ts so lint:selfhost-secrets shares it.
 *  See docs/history/2026-08-25-prerelease-audit.md B1. */
function assertNoDevSecretsInProd(val: Env): string[] {
  return val.NODE_ENV === "production" ? weakSecretReasons(val) : [];
}

export type Env = z.infer<typeof Schema>;

/** Drop empty-string values, so `${VAR:-}` means "unset" everywhere.
 *
 *  docker-compose passes an unset variable as an EMPTY STRING, not as absent
 *  (docs/architecture/platform-spec.md §14.6). For a plain `z.string().optional()` that is merely untidy, but for
 *  an enum it is a HARD BOOT FAILURE — `z.enum(["turnstile"])` rejects "" and the api
 *  crash-loops with "Invalid enum value ... received ''". A coerced number is worse and
 *  quieter: Number("") is 0, so `.positive()` fails and a blank line in .env stops the
 *  instance from starting.
 *
 *  That is not hypothetical. Wiring these settings through compose (which is itself a
 *  fix, for settings that reached nothing) turned "absent" into "" for COBBLR_TIER,
 *  COBBLR_CAPTCHA_PROVIDER, TRY_TTL_DAYS and the trial-reap window all at once, and the
 *  first instance built from it crash-looped on boot. Handling it per-field means
 *  remembering, every time; handling it here means the schema can read the way it looks
 *  like it reads.
 *
 *  An operator wanting to blank a value already does it by leaving the line empty, which
 *  is exactly what this treats as "not set". No setting in this schema uses "" to mean
 *  something different from unset. */
function withoutEmpties(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(source)) {
    if (v !== "") out[k] = v;
  }
  return out;
}

function loadEnv(): Env {
  const parsed = Schema.safeParse(withoutEmpties(process.env));
  if (!parsed.success) {
    // Print every failure and exit. Don't try to keep running with
    // broken config — that's how staging-style "it works for me" bugs
    // are born.
    console.error("Invalid environment:");
    for (const issue of parsed.error.issues) {
      console.error(`  ${issue.path.join(".")}: ${issue.message}`);
    }
    process.exit(1);
  }
  const devSecretErrs = assertNoDevSecretsInProd(parsed.data);
  if (devSecretErrs.length > 0) {
    console.error("Refusing to boot with dev/placeholder secrets in production:");
    for (const e of devSecretErrs) console.error(`  ${e}`);
    process.exit(1);
  }
  const devRefusal = devModeRefusal(process.env);
  if (devRefusal) {
    console.error(`Refusing to boot: ${devRefusal}`);
    process.exit(1);
  }
  const destinations = destinationsProblem(publicBaseUrl());
  if (destinations) {
    console.error(`Refusing to boot: ${destinations}`);
    process.exit(1);
  }
  return parsed.data;
}

export const env = loadEnv();

export { withoutEmpties as _withoutEmpties, Schema as _Schema };
export { assertNoDevSecretsInProd as _assertNoDevSecretsInProd };
