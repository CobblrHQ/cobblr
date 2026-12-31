# Self-hosting Cobblr

Run Cobblr on your own machine, on your own network, with nothing but Docker.
No subscription, and nothing you have to sign up for to use it. This guide gets
you to a working instance you can open from your phone - **including the
camera**, which is the one part that needs a little care.

## Two install paths

- **Image-based (two files, no build) - recommended** -
  [`deploy/selfhost/standalone/`](./deploy/selfhost/standalone/README.md): a
  compose file + a `.env`, pulling prebuilt multi-arch images (amd64 + arm64,
  so a Raspberry Pi runs the same file). Updates are `docker compose pull`,
  including across PostgreSQL majors. The setup builder at
  docs.cobblr.xyz/setup-builder generates both files for you.
- **Clone-and-build** - the rest of this guide. Build the images from this
  repository yourself. Pick this to run modified code, or if you would rather
  not pull a prebuilt image.

Everything below (HTTPS modes, privacy knobs, backups) applies to both paths.

On **Windows Server**, see
[`docs/operations/WINDOWS_SERVER.md`](./docs/operations/WINDOWS_SERVER.md): a
Linux VM on Hyper-V running the paths above, or a native install.

## Why HTTPS is not optional (the camera)

Browsers only allow a web app to use the **camera or microphone** in a *secure
context* - that means **HTTPS**, or `localhost`. A plain address like
`http://192.168.1.50:8088` is *not* secure, so the browser silently refuses the
camera. There is no setting or flag that changes this on a phone; it's a
browser rule, not a Cobblr one.

So to scan barcodes or take photos from your phone, Cobblr has to be served
over HTTPS. The good news: you can get **real, trusted HTTPS on a purely local
box, for free, without forwarding any ports or buying a domain.** That's what
the bundled Caddy proxy does.

You have a few options, easiest first:

| Option | Cost | Phone setup | Needs |
|---|---|---|---|
| **DuckDNS** (recommended) | free | none | a free subdomain + outbound internet |
| **Cloudflare** | free | none | your own domain on Cloudflare DNS |
| **Tailscale** (our favorite - remote access too) | free | install the app once | a tailnet |
| **Offline / `tls internal`** | free | install a cert on each device | nothing |

DuckDNS, Cloudflare, and Tailscale each give a **publicly-trusted certificate**,
so your phone just works - nothing to install. DuckDNS and Cloudflare stay
entirely on your LAN; the box only needs *outbound* internet to prove it owns
the name (a DNS challenge - no ports opened, nothing exposed to the internet).
Tailscale reaches your box over your private tailnet, so it also works away from
home.

## Prerequisites

- A machine on your LAN with **Docker + Docker Compose** (Linux, a Mac, a NAS,
  a Raspberry Pi 4/5, an old laptop - anything that runs Docker).
- Its LAN IP (e.g. `192.168.1.50`). Give it a DHCP reservation so it doesn't
  change.

## Quick start (DuckDNS - recommended)

1. **Claim a free subdomain.** Go to [duckdns.org](https://www.duckdns.org),
   sign in, pick a name (e.g. `myshop` → `myshop.duckdns.org`), and set its
   IP to your box's **LAN IP** (yes, a public DNS name is allowed to point at a
   `192.168.x.x` address). Copy your **token**.

2. **Clone and configure.**
   ```bash
   git clone <this-repo> cobblr && cd cobblr
   cp deploy/selfhost/.env.example .env
   ```
   Edit `.env`:
   - `COBBLR_SITE_ADDRESS=myshop.duckdns.org`
   - `DUCKDNS_TOKEN=<your token>`
   - `SUPERADMIN_EMAILS=<your email>` so your account is also the instance operator
     (the `/admin` console, above every workspace)
   - Generate the secrets it asks for (`openssl rand -hex 32` for `JWT_SECRET`,
     `openssl rand -hex 16` for `TENANT_CREDS_ENCRYPTION_KEY`), and set a real
     `POSTGRES_PASSWORD` (matching it in the two `DATABASE_URL`s).

3. **Bring it up.**
   ```bash
   docker compose -f docker-compose.yml -f deploy/selfhost/docker-compose.selfhost.yml up -d --build
   ```
   First run builds the images and requests the certificate (a few minutes).

4. **Open it** at `https://myshop.duckdns.org` - from your laptop *and* your
   phone (both on the same LAN). Create your account (signup is open on first
   run). Test the camera in the scan/photo flow.

5. **Signup closes itself.** The template ships `PUBLIC_SIGNUP_ENABLED=first`:
   signup is open until the first account exists, then closed. Set it to `true`
   to leave signup open on purpose, or `false` to close it from the start.

## Cloudflare (your own domain)

If you own a domain and keep its DNS on Cloudflare (free plan):

1. Create a Cloudflare API token scoped **Zone → DNS → Edit** for your zone.
2. Add a DNS record `cobblr.yourdomain.com` → your box's LAN IP.
3. In `.env`:
   ```
   COBBLR_CADDYFILE=./deploy/selfhost/Caddyfile.cloudflare
   COBBLR_SITE_ADDRESS=cobblr.yourdomain.com
   CLOUDFLARE_API_TOKEN=<token>
   ```
4. Bring the stack up as above.

## Tailscale (our favorite - and it works away from home)

We run Cobblr's own hosted instances behind [Tailscale](https://tailscale.com)
and love it. If you already use it (or don't mind installing it), it gives you
real HTTPS **and** secure access from anywhere - not just your LAN - with nothing
to configure per device. Tailscale terminates TLS itself, so you skip the bundled
Caddy proxy here.

1. Install Tailscale on the box and on your phone/laptop, all signed into the
   same tailnet.
2. Bring up the stack **without** the self-host (Caddy) overlay - just the base
   compose, which serves the web UI on port `8088`:
   ```bash
   cp deploy/selfhost/.env.example .env    # still set the secrets: JWT_SECRET, TENANT_CREDS_ENCRYPTION_KEY, POSTGRES_PASSWORD
   docker compose up -d --build
   ```
3. Expose the web container over your tailnet with a real cert:
   ```bash
   sudo tailscale serve --bg 8088
   ```
   Tailscale prints an `https://<box>.<your-tailnet>.ts.net` URL.
4. Open that URL on your phone (with Tailscale connected). Real cert → the camera
   works, and it's reachable wherever you are, not only at home.

Trade-off vs. DuckDNS: every device that opens Cobblr must be on your tailnet
(install the app + sign in once). In return you get encrypted access from
anywhere, free. For a plain-LAN, no-account setup - a shared shop screen, a
guest's phone - DuckDNS (above) or the offline option (below) stay the right
pick. (The base compose runs the server as production and publishes Postgres, the
API and the web port on the box's own loopback address only, which is all
`tailscale serve` needs. To publish the web port on your network on purpose, set
`WEB_BIND=0.0.0.0` in `.env`. Because it runs as production, the secrets above
must be real values: placeholders stop it booting.)

## Offline (no domain, no internet for TLS)

Fully air-gapped option. Caddy runs its own certificate authority; the cost is
that each device must trust that CA once.

1. In `.env`:
   ```
   COBBLR_CADDYFILE=./deploy/selfhost/Caddyfile.internal
   COBBLR_SITE_ADDRESS=192.168.1.50     # or a name like cobblr.local
   ```
2. Bring the stack up.
3. Export Caddy's root CA and install it on each phone/laptop:
   ```bash
   docker compose -f docker-compose.yml -f deploy/selfhost/docker-compose.selfhost.yml \
     exec caddy cat /data/caddy/pki/authorities/local/root.crt > cobblr-root.crt
   ```
   - **iOS:** AirDrop/email `cobblr-root.crt` to the phone → install the profile
     (Settings → General → VPN & Device Management), then **enable full trust**
     under Settings → General → About → Certificate Trust Settings.
   - **Android:** Settings → Security → Encryption & credentials → Install a
     certificate → CA certificate.

Prefer DuckDNS or Cloudflare if you can - they skip this entirely.

## AI with your Claude subscription (optional)

Your own Claude plan (Pro, Max, Team or Enterprise) can be the AI, with no API
key, through one extra container that is off unless you ask. For your own
instance and your own plan only: Anthropic's
[terms](https://code.claude.com/docs/en/legal-and-compliance) apply to your
account, and everyone who can add an AI connection on your instance spends your
plan.

1. On a computer with Claude Code installed, run `claude setup-token` and copy
   the token (it lasts one year).
2. In the folder that holds your `docker-compose.yml`, add two lines to `.env`.
   Keep `caddy` and any other profile you already have in the second one:

   ```bash
   CLAUDE_CODE_OAUTH_TOKEN=paste-the-token-here
   COMPOSE_PROFILES=caddy,claude
   ```

3. Start it (download the current `docker-compose.yml` first if yours has no
   `claude-helper` service):

   ```bash
   docker compose pull && docker compose up -d
   ```

4. In Cobblr: **Configuration → AI**, add **Claude subscription (helper)**, then
   **Test**. The test asks for a real reply and shows it a picture.

On its first start the helper downloads Claude Code. Claude Code is downloaded
from Anthropic, it is not part of our image, so the first few minutes Test says
it is still downloading. To run another version than the pinned one, add
`CLAUDE_CODE_VERSION=<version>` to `.env` and run `docker compose up -d`.

A new token goes into the same line of `.env`, then `docker compose up -d` (a
restart is not enough). To stop using it: `docker compose rm -sf claude-helper`,
take `claude` out of `COMPOSE_PROFILES`, delete the token line, and remove the
connection in Cobblr. If the test fails, it says what to do;
`docker compose logs claude-helper` shows the rest.

## Troubleshooting

- **Phone can't reach the DuckDNS name, laptop can.** Some routers and Pi-hole
  block public names that resolve to private IPs ("DNS rebind protection"). Add
  an exception for your DuckDNS name, or add a local DNS entry mapping the name
  to the LAN IP.
- **Certificate didn't issue.** Check `docker compose ... logs caddy`. Usual
  cause: wrong `DUCKDNS_TOKEN`/`CLOUDFLARE_API_TOKEN`, or the box has no
  outbound internet. Certs are cached under `./data/caddy` once issued.
- **Camera still blocked.** Confirm the address bar shows `https://` with no
  warning. On the offline option, the CA must be *trusted* (iOS: the extra
  Certificate Trust Settings toggle), not just installed.

## Updating

```bash
git pull
docker compose -f docker-compose.yml -f deploy/selfhost/docker-compose.selfhost.yml up -d --build
```
Database migrations run automatically on api start, including across
PostgreSQL major versions (the db image upgrades its own data directory in
place, leaving the old cluster untouched as the rollback).

On the standalone image stack you can hand the update to the box: add the
`autoupdate` profile (`COMPOSE_PROFILES=caddy,autoupdate` in `.env`) and run
`docker compose up -d` once. A small updater then pulls newer images every
four hours and restarts only the Cobblr containers that changed. There is
about one new build a day, so a four-hourly check is still about one restart a
day. It just never has to guess which hour is the right one in your part of the
world. `WATCHTOWER_SCHEDULE` takes a cron expression if you would rather pick
the moment, and `WATCHTOWER_TZ` reads it in your own zone. Pairs well with
`COBBLR_VERSION=nightly`. It is off by default because it needs the Docker
socket. The clone-and-build path above has nothing to pull, so it stays a
manual `git pull` and rebuild.

**Updates are a one-way door.** Migrations are forward-only: moving to a newer
build is always supported, but going *back* to an older one can meet a database
the older code does not understand. If you track a bleeding-edge build, keep
backups (below), so rolling back means restoring one.

### Experimental modules

Modules marked `experimental` are rough, narrow, and may change or be removed.
Digital Fabrication (printers and machines) is `beta` and always loads. The
parts of it still moving (robot arms, kilns, embroidery, electronics
production) say "experimental" on their own switch. The image-based install
template sets the line below so other experimental modules stay out; the
clone-and-build template leaves it off, so they load. Set

```
COBBLR_DISABLE_EXPERIMENTAL_MODULES=true
```

in your `.env` to keep them out entirely (not loaded, not mounted, no
background workers). They show an amber "Experimental" badge in the module
picker when loaded, and when one is left out the picker says the server's
settings did it.

## Where your users go with a question

The **Feedback** button and the account menu offer whatever community places
this deployment configures. Set none and neither shows a link; set one and only
that appears. They are listed in the order below, which is chat first (fastest
answer), then the forum (an answer that stays findable), then the tracker
(filing one is work, and most questions are not bugs).

| Variable | Shown as | For |
|---|---|---|
| `COBBLR_DISCORD_INVITE_URL` | Discord | Same-day questions. This project's own is `https://discord.gg/KXZMJDCnz9`. `DISCORD_INVITE_URL` still works; the prefixed name wins if both are set. |
| `COBBLR_FORUM_URL` | Community forum | Longer questions and searchable answers. This project's own is `https://community.cobblr.xyz`. |
| `COBBLR_ISSUES_URL` | Issue tracker | Your own tracker, if you run a fork. Leave it unset and no tracker is offered. |
| `COBBLR_DOCS_URL` | Documentation | Where a feature is explained: `https://docs.cobblr.xyz`. |

Point them at your own places if you run a community of your own. Otherwise
paste the three above and your users reach the project's.

Each must be an `http(s)` URL; anything else is ignored rather than rendered.
An empty value counts as unset, which matters because compose passes an unset
variable through as an empty string.

The **"Open an issue"** button on a self-hosted instance is separate from that
list: it carries the report the user just typed, prefilled, and it goes to this
project's own GitHub tracker. That is deliberate - it is the only tracker a
self-hoster can reach, since our PRs and CI sit on a private network - and it is
where a bug in Cobblr itself belongs.

Set any of these on your instance and they appear in the **Feedback** box and the account menu. Set none and neither shows a link.

| Variable | Shown as | For |
|---|---|---|
| `COBBLR_DISCORD_INVITE_URL` | Discord | Same-day questions. The older `DISCORD_INVITE_URL` still works. |
| `COBBLR_FORUM_URL` | Community forum | Longer questions, and answers that stay findable. |
| `COBBLR_ISSUES_URL` | Issue tracker | Your own tracker, if you run a fork. |
| `COBBLR_DOCS_URL` | Documentation | Where a feature is explained. |

They are offered chat first, then forum, then tracker, then docs: chat gets the fastest answer, and filing an issue is work most questions do not need. Each must be an `http(s)` URL; anything else is ignored rather than shown. An empty value counts as unset.

The **"Open an issue"** button on a self-hosted instance is separate: it carries the report you just typed and goes to Cobblr's own tracker, because that is where a bug in Cobblr belongs.

## Discord messages

Cobblr can send each person a Discord message before things go off, and one
morning list of what is due. That needs two things on the server, and without
both nobody can connect Discord, so it is not offered anywhere: no Connect
Discord button, no Discord schedule, no Discord DM binding. Notifications reach
people in the app and by email instead. A server admin sees one note saying so
on **Your account → Notifications → Phone, Discord, email & in-app**.

| Variable | What it is |
|---|---|
| `DISCORD_CLIENT_ID`, `DISCORD_CLIENT_SECRET` | A Discord application's OAuth2 credentials (Discord Developer Portal → your application → OAuth2). Used only to learn who the person is (`identify`). |
| `DISCORD_REDIRECT_URI` | The callback registered on that application. Defaults to `PUBLIC_BASE_URL` + `/api/v1/me/discord/oauth-callback` when `PUBLIC_BASE_URL` is set. |
| `COBBLR_DISCORD_BOT_URL` | The bot that sends the messages. Direct messages go to this URL's `/dm`; Cobblr does not hold the bot's token for them. |
| `COBBLR_DISCORD_BOT_TOKEN`, `COBBLR_DISCORD_BOT_TOKEN_FILE` | The bot's token (or a file holding it), for managing a linked Discord server's channels (Integrations, Discord servers). Optional: without it that section says it is not set up. It stays on the server, in no page and no assistant reply. |
| `DISCORD_SERVER_REDIRECT_URI` | Where Discord sends a person back after they add the bot to a server. Defaults to `PUBLIC_BASE_URL` + `/api/v1/discord/server-callback`; register it on the Discord application. |

Set all of them and restart the api: the doors come back, and connecting sends
a test message to prove a message reaches the person.

## Push notifications

Notifications on people's phones and computers, the iPhone and iPad Home
Screen app included, work out of the box: no account, no key to get, no cost.
On first start the server makes its own push key pair (VAPID) and keeps it in
the database, so it survives restarts and backups, and every device that turns
notifications on stays subscribed to it. Restoring a backup restores the keys;
an instance started fresh makes new ones, and each device turns notifications
on again.

The server sends each notification straight to the push service of the
person's browser: Apple (`*.push.apple.com`), Google (`fcm.googleapis.com`),
Mozilla (`*.push.services.mozilla.com`) or Microsoft (`*.notify.windows.com`),
over https. There is no Cobblr relay in between, so the server needs outbound
https to those hosts; a box behind a firewall that allows only some hosts
should allow these. The message is encrypted to the person's device, so the
push service cannot read it.

| Variable | What it is |
|---|---|
| `EGRESS_ALLOW_LOCAL` | Services on this server itself (host or host:port, comma separated, e.g. `127.0.0.1:8123`) that a webhook or connector address typed by an admin may reach. Empty by default: loopback is refused like the cloud metadata address. |
| `VAPID_SUBJECT` | Who the push services may contact about your server's pushes: `mailto:you@example.com` or an https address. Defaults to `PUBLIC_BASE_URL` when that is https. |
| `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY_FILE` | Optional: your own key pair instead of the one the server makes. The private key goes in a file (never the variable itself). Set both or neither. Changing the pair later means every device turns notifications on again. |

## Backups

The stack takes a **nightly `pg_dumpall`** to `./data/backups/daily` on its own
(Sundays are also copied to `weekly/`; 30 daily and 12 weekly are kept). That is
the copy to restore from.

Your data also lives in bind-mounted folders under `./data/` (Postgres, uploaded
files, installed modules, Caddy certs). Back up that whole tree for the files -
but **a copy of the Postgres directory taken while the server is running is a torn
snapshot and may not restore.** That is what the dumps are for; copy them off the
box, since they sit on the same disk as the database. Both ways of running the
stack (the image-based one and the clone-and-build one with the overlay) have the
`backup` service. The app reads its last-dump stamp: `/healthz` reports
`server_dump` with the dump's age, and Configuration → Backup says when the
newest dump is more than 36 hours old. Uploaded files are not in the dumps, and
the Backup page says so; copy `./data/files` off the box as well.

Restore a dump onto the same `.env` (keep `TENANT_CREDS_ENCRYPTION_KEY`) and an
empty Postgres folder (`data/postgres` for the clone-and-build stack,
`data/db` for the image-based one; empty the one your stack uses): the database alone first, then the dump into the whole cluster,
then the uploaded files (a dump holds rows, not files), then everything else.
```bash
docker compose up -d db
docker compose exec db pg_isready -U cobblr -d cobblr_meta   # until "accepting connections"
gunzip -c cobblr-<stamp>.sql.gz | docker compose exec -T db psql -U cobblr -d postgres
cp -a /path/to/the/old/data/files ./data/
docker compose up -d
```
`role "cobblr" already exists` and `database "cobblr_meta" already exists` are
the new database's own; any other `ERROR` means the restore is incomplete.

To take one by hand:
```bash
docker compose -f docker-compose.yml -f deploy/selfhost/docker-compose.selfhost.yml \
  exec db pg_dumpall -U cobblr | gzip > cobblr-backup-$(date +%F).sql.gz
```

## How much each workspace keeps

Uploaded files have no limit unless you set one. `COBBLR_FILES_QUOTA_MB=10240` in
`.env` caps each workspace at 10 GB: an upload, or a zip, that would go past it is
refused with how full the workspace is, and the Files page shows "used of 10 GB".
Deleting files gives the room back.

## FIPS mode (optional)

Only for a shop that has to use FIPS-validated cryptography. The published image has **no** FIPS provider: you
build your own image on top of it with the OpenSSL 3 FIPS provider, its `fipsmodule.cnf`, and `OPENSSL_CONF` and
`OPENSSL_MODULES` pointing at them (Node's own FIPS mode documentation has the format). The project has not built or
validated such an image.

Back up the database and keep `.env` with it, then:

1. Set `COBBLR_FIPS_PREPARE=true` and restart. A password moves to the approved format at its owner's next sign-in.
2. Re-seal what is stored, until `--status` lists nothing in an older format:

   ```sh
   docker compose exec api node dist/tools/rotate-tenant-creds-key.js
   docker compose exec api node dist/tools/rotate-tenant-creds-key.js --status
   ```

3. Have everybody sign in once. Station PINs have to be set again.
4. Set `COBBLR_FIPS_MODE=true` and restart. The log says `[fips] FIPS mode is on`; if something is missing the
   server refuses to start and says what.

Somebody who did not sign in during step 3 needs a password reset. `COBBLR_FIPS_MODE=false` turns it off again.

## Privacy - what leaves the box

Cobblr makes **no unsolicited phone-home**: nothing calls Cobblr's servers at
startup or on a schedule, there's no telemetry, analytics, error-reporting, or
update check to any external service. Your data stays in your Postgres. A few
*features* do reach third-party services - here is what they contact and how to
turn each off. Two of them run on a schedule once their feature has data, and
there is no single switch that turns every outbound call off: use the full
air-gap list below.

| Feature | Contacts | Default | Turn off |
|---|---|---|---|
| **Barcode scanning** | upcitemdb, Open Food/Products/Beauty Facts, DuckDuckGo (+ go-upc if you opt in) | on when you scan | `COBBLR_SCAN_EXTERNAL_LOOKUPS=false` |
| **Vendor QR lookups** | the maker's own API (e.g. a filament brand's spool service). These ask for a contact address, so `COBBLR_OPERATOR_EMAIL` (or your first `SUPERADMIN_EMAILS`) is sent with the request so they can reach *you*. Unset means the lookup is skipped, never sent under anyone else's name | only when you scan a vendor QR | leave `COBBLR_OPERATOR_EMAIL` unset, or `COBBLR_SCAN_EXTERNAL_LOOKUPS=false` |
| **AI features** | your chosen LLM provider (OpenAI/Anthropic/…) | needs *your* key - nothing without one | `COBBLR_AI_ENABLED=false` |
| **Order pages** | the store a person bought from, to read the status of an order they filed (tracking, delivery) | on in both self-host stacks, and runs on a schedule for orders that have a page to read | `COBBLR_ORDER_PAGE_READS=false` |
| **Store product pages** | the store's own product page, read when an order line is filed so its name and options can be filled in | when an order line is filed | `COBBLR_ORDER_PAGE_READS=false`, or don't file store orders |
| **Filament catalog search** | `donkie.github.io` (the open SpoolmanDB list of filaments) | only when someone searches the filament catalog | don't use that search; block the host at your firewall |
| **Module registry** | `raw.githubusercontent.com/CobblrHQ/registry` (the catalog of modules published outside a release) | only when an admin opens the module marketplace | point `COBBLR_REGISTRY_URL` at your own, or don't open it |
| **TLS certificate** | Let's Encrypt / your DNS provider | on (unless the offline `tls internal` option) | use the offline option |
| **Push notifications** | the push service of each person's browser (Apple, Google, Mozilla, Microsoft), carrying a notification encrypted to their device | only for people who turned notifications on for a device | they turn it off, or a workspace binding turns push off |

Google-Drive backups, Discord/Slack notifications and an external barcode
resolver are **off unless you configure them**.

### Barcode providers - fine-grained control

Each catalog provider is independently switchable, and you can supply your own
API key where one exists. Set these in `.env`:

| Var | Default | What it does |
|---|---|---|
| `COBBLR_SCAN_EXTERNAL_LOOKUPS` | `true` | Master switch - `false` means **no** third-party barcode calls at all. |
| `COBBLR_SCAN_OPENFACTS` | `true` | Open Food/Products/Beauty Facts (free, open data - the most privacy-friendly). |
| `COBBLR_SCAN_UPCITEMDB` | `true` | upcitemdb (free shared tier). |
| `COBBLR_SCAN_UPCITEMDB_KEY` | - | Your [upcitemdb](https://www.upcitemdb.com) paid key → your own quota (the free tier above needs none). |
| `COBBLR_SCAN_WEBSEARCH` | `true` | DuckDuckGo image/text fallback for codes no catalog knows. |
| `COBBLR_SCAN_RESEARCH_DAILY` | `200` | How many products a day each workspace may have looked up on the web to fill the fields a scan left empty (a wine's ABV). `0` turns it off; it is also off when `COBBLR_SCAN_WEBSEARCH` is. Sent: the brand, the product's name and the names of the empty fields. |
| `COBBLR_SCAN_GOUPC_API_KEY` | - | Your [go-upc](https://go-upc.com) API key → their **official API** (best coverage). |
| `COBBLR_SCAN_GOUPC` | `false` | Enable go-upc's HTML *scraper* (no key). Off by default - we don't ship a scraper that runs unasked; prefer the API key above. |

### The barcode network

Open databases cover groceries, books, and music from any install. Everything else
- electronics, toys, hardware, tools, craft supplies - lives in databases a stock
install has no key for. The barcode network closes that gap: you get everyone
else's corrections, and yours go back in.

It is **off unless you turn it on**, and it is never a dependency. A scanned
barcode goes to the service, which returns open-data records plus corrections
contributed by people on the network. Your own providers above still handle
anything it doesn't know, and if it is slow or unreachable the scan falls back to
them.

Joining is both directions at once: you read the shared corpus and your
corrections travel back. Everything that travels is listed here, door by door.
None of it carries your email, your workspace name, a price or the rest of what
you scanned. Where an id travels, it is an opaque per-person id made with a
secret that stays on your install.

- **Corrections.** The corrected value, the barcode, which field it fixed, and
  the opaque id.
- **Pack contents.** When a split pack has every unit filed with a colour: the
  store's host name, the product title, the options that say which pack, and
  each unit's colour, box colour and part number, with the opaque id. This is
  learned from the person's order receipts, so it tells the network which
  stores people buy from.
- **Label words.** The product words read off a photographed label (brand,
  name, colour, series), hashed on the network side, with the opaque id. Never
  the photo itself.
- **Photos.** An item photo is sent only when `COBBLR_PHOTO_OBSERVATIONS=true`
  and the person has agreed to it. It is off by default.
- **Deleting a person's photos.** When an account is deleted, or the person asks
  for their photos to be removed, the network is told that opaque id so it
  unlinks or deletes what it kept.

Sign up at [account.cobblr.xyz](https://account.cobblr.xyz) for a per-install
key, then set both:

| Var | Set it to | What it does |
|---|---|---|
| `COBBLR_BIDB_URL` | `https://barcodes.cobblr.xyz` | The shared corpus to consult. Unset keeps the tier inert, which is why the key alone does nothing. |
| `COBBLR_BIDB_KEY` | the key from your account | Sent as a bearer token. |

One thing to expect: records that came from another database whose licence
forbids passing them on are withheld, and where a human correction sits on top of
one you get the correction and nothing else. That is those licences rather than a
Cobblr preference, and it is why a lookup sometimes returns less than you
expected. The full model, the fair-use limits and both terms documents are on
[docs.cobblr.xyz](https://docs.cobblr.xyz).

### Full air-gap

For an instance that makes **no** outbound calls beyond TLS renewal:
```
COBBLR_AI_ENABLED=false
COBBLR_SCAN_EXTERNAL_LOOKUPS=false
COBBLR_ORDER_PAGE_READS=false
```
Don't open the module marketplace: it reads its registry only when an admin
opens it (an empty `COBBLR_REGISTRY_URL` means the default registry, not none).
Leave `COBBLR_BIDB_URL` and `COBBLR_BIDB_KEY` unset, don't use the filament
catalog search, and don't set a Discord, Slack, Google Drive or push-sender
address. Anything you configure yourself reaches the address you gave it.
Pair that with the offline **`tls internal`** option and the install is fully
local.
