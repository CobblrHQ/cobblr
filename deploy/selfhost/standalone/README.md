# Standalone self-host stack (image-based)

The two-file install: this `docker-compose.yml` + a `.env` (copy
`.env.example`). No clone, no build, images come from GHCR, multi-arch
(amd64 + arm64, so a Raspberry Pi runs the same file).

This is the recommended way to run Cobblr. If you would rather build the images
yourself, [SELF_HOSTING.md](../../../SELF_HOSTING.md) one level up has that path.

## Install

```bash
mkdir cobblr && cd cobblr
# fetch the two files (from this repo's deploy/selfhost/standalone/)
curl -fsSLO https://raw.githubusercontent.com/CobblrHQ/cobblr/main/deploy/selfhost/standalone/docker-compose.yml
curl -fsSL  https://raw.githubusercontent.com/CobblrHQ/cobblr/main/deploy/selfhost/standalone/.env.example -o .env
# edit .env: set the required secrets (each has a generation command inline)
# and your COBBLR_SITE_ADDRESS + TLS mode
docker compose up -d
```

First boot migrates the database and creates the admin invite flow; open your
site address and follow the signup. The template ships
`PUBLIC_SIGNUP_ENABLED=first`, so signup closes by itself once the first
account exists; set it to `true` to keep signup open on purpose. HTTPS ships in the box: the `caddy`
profile (`COMPOSE_PROFILES=caddy`, the default) runs the bundled TLS proxy
with four modes, `cloudflare` | `internal` | `tsnet` | `duckdns` (legacy)
(`COBBLR_TLS_MODE`). Set `COMPOSE_PROFILES=` empty to run bare behind your own
proxy or `tailscale serve/funnel`. The web container binds to loopback always.

### If you pick `tsnet`

Two things decide whether a certificate ever arrives, and neither of them
reports a problem when it is wrong.

- **Enable MagicDNS and HTTPS certificates on your tailnet first**, on the
  admin console's DNS page. Without them, no certificate can be issued for any
  name.
- **`COBBLR_SITE_ADDRESS` must be the node's own full name**, tailnet included.
  The proxy registers using only the first part of it, so a wrong tailnet still
  joins, still shows Connected, and still looks healthy, while the certificate
  is requested for a name you do not own and the browser fails with
  `SSL_ERROR_INTERNAL_ERROR_ALERT`. The tailnet part is on that same DNS page
  and is often not `tail1234`. Watch for a leftover node too: if `cobblr` is
  taken, this one joins as `cobblr-1`.

Correcting only the tailnet part keeps the node, so `docker compose up -d caddy`
is the whole fix. Changing the first part makes a new node and asks for
approval again. Full walkthrough: https://docs.cobblr.xyz/self-hosting/install

## AI with your Claude subscription (optional)

Your own Claude plan can be the AI, through one extra container that is off
unless you ask: [four steps](../../../SELF_HOSTING.md#ai-with-your-claude-subscription-optional).

## Update

```bash
docker compose pull && docker compose up -d
```

To have that happen by itself every day, add the `autoupdate` profile
(`COMPOSE_PROFILES=caddy,autoupdate`) and run `docker compose up -d` once: a
small updater checks for newer images every four hours and recreates only the
Cobblr containers that changed. About one build is published a day, so that is
still about one restart a day, and no fixed hour has to be right for every
timezone. `WATCHTOWER_SCHEDULE` takes a cron expression if you would rather
pick the moment yourself. Pairs with
`COBBLR_VERSION=nightly`. Off by default because it mounts the Docker socket.

The one thing the updater cannot do is re-read `.env`. It re-creates a container
by cloning the running one's environment, and Compose only reads `.env` when a
container is *created*. So an `.env` you edited can sit unapplied while fresh
containers keep starting on new images, and nothing anywhere reports it. One box
ran for weeks with its captcha configured in `.env` and switched off in the
container that way. **After any `.env` change, run `docker compose up -d`.** A
`docker restart` will not do it, and neither will the next automatic update.

To find out whether that has already happened to you:

```bash
curl -fsSLO https://raw.githubusercontent.com/CobblrHQ/cobblr/main/deploy/selfhost/standalone/check-env-drift.sh
chmod +x check-env-drift.sh && ./check-env-drift.sh
```

It compares what your running containers actually hold against `.env` and names
the keys that differ, never the values, since a drifted one is usually a secret.
Exit code 0 is clean, 1 is drift, 2 means it could not check (which it also
reports when it compared nothing, rather than calling that a pass).

That is the whole update story, **including across PostgreSQL major
versions**, the db image upgrades its own data directory in place, leaving
the old cluster beside it as the rollback. Pick your lane with
`COBBLR_VERSION` in `.env`: `stable` (default via `latest`) | `nightly` |
a pinned `2026.8.0` | a frozen `nightly-YYYY-MM-DD` snapshot.

**Updates are a one-way door**: migrations are forward-only, so moving DOWN a
lane (nightly → stable) can meet a database the older image does not
understand. Keep backups if you ride nightly; rolling back means restoring one.

## Backup

Everything lives in bind mounts under `${COBBLR_DATA_ROOT:-./data}/`, the
database, uploaded files, runtime-installed modules, TLS certs. Set
`COBBLR_DATA_ROOT` in `.env` to relocate every mount at once (a NAS, a data
disk). Deliberately no named volumes.

Copying that tree while the stack is **stopped** is a complete backup. Do not
copy a Postgres data directory while the server is running: that is a torn
snapshot that may not restore.

For a live backup, use the dumps instead. A `pg_dumpall` runs every day at
`BACKUP_AT` (default 03:00, read in the zone `BACKUP_TZ` names, or `TZ`;
UTC when neither is set) and lands in
`${COBBLR_DATA_ROOT}/backups/daily` (Sundays are also copied to `weekly/`),
kept for 30 days and 12 weeks, and restores anywhere. A dump only counts as
usable after both the dump and compression succeed, gzip integrity and the cluster
dump completion marker pass, and the file clears `BACKUP_MIN_BYTES`. Output stays in a `.partial.*` file until it is complete,
then becomes `.sql.gz`, readable by any user on the box (mode 0644) so a copy you run as yourself can
pull it. Failed output is kept as `.failed` for two days.
Existing daily and weekly archives are verified before taking a retention slot.
Only completed dumps count toward retention, so a large incomplete dump
cannot evict the last good backup.

**If you copy the dumps off this machine**, run your copy job after
`BACKUP_AT`, and have it wait for `${COBBLR_DATA_ROOT}/backups/last-dump`: a
completed dump writes today's stamp and path there. The hour used to be "24 h
after the backup container last started", which drifted every time you pulled;
on the hosted boxes that left the newest dump in off-box storage up to 41 h
old while every check on the box read it as fresh. Anchoring the hour is what
makes the pair orderable.

To take one by hand:

```bash
docker compose exec db sh -c 'pg_dumpall -U "$POSTGRES_USER"' | gzip > cobblr-$(date +%F).sql.gz
```

Restore one, onto a new box or in place of a broken install. Start from the
same `.env` the dump came from (`TENANT_CREDS_ENCRYPTION_KEY` above all: without
it, stored integration credentials cannot be opened) and an empty `data/db`:

```bash
docker compose up -d db                                   # the database alone, first
docker compose exec db pg_isready -U cobblr -d cobblr_meta  # repeat until "accepting connections"
gunzip -c cobblr-<stamp>.sql.gz | docker compose exec -T db psql -U cobblr -d postgres
cp -a /path/to/the/old/data/files ./data/                 # a dump holds rows, not uploaded files
docker compose up -d                                      # then everything else
```

The dump makes and fills every database itself, which is why it goes in before
the api starts and why psql is pointed at `postgres`. A dump taken without
`--clean` can report `role "cobblr" already exists` and
`database "cobblr_meta" already exists` from the fresh database. The automatic
clean dump instead reports `current user cannot be dropped`, followed by
`role "cobblr" already exists`, because psql is using that bootstrap role.
These messages are harmless; any other `ERROR` means the restore is incomplete.
Uploaded files (photos, attachments) live in `data/files`, not in the dump, so
copy that folder from the old install or its backup too.

**These dumps live on the same disk as the database.** Copy them somewhere else.
That is the part this stack cannot do for you.

## Troubleshooting

- **`db` restarts on first boot**, check `docker compose logs db`; a
  `[db-auto-upgrade]` line means it found an older cluster and is upgrading it
  in place (minutes, once).
- **Camera/scanner refuses**, the app requires HTTPS for camera access; see
  the TLS modes above (the `internal` mode works fully offline).
- **Where did my uploads go after an update?** They didn't: files persist
  under `./data/files` because `COBBLR_FILES_ROOT` points there.
  `scripts/lint-selfhost-mounts.ts` (CI) asserts every api mount targets an
  env-var-backed path, after an earlier revision of this file got that wrong.
  If you ran that early revision: salvage with
  `docker compose cp api:/app/_files ./data/files-recovered` and
  `docker compose cp api:/var/cobblr/sandboxed-modules ./data/modules-recovered`,
  then merge into `./data/files` / `./data/modules`.
- **What version am I running?** `curl -s localhost:8088/api/v1/healthz`: 
  `version` is your `COBBLR_VERSION` lane, `build_sha` the exact build.

Full guide (TLS walkthroughs, privacy/outbound table, per-provider scan
config, air-gap): [SELF_HOSTING.md](../../../SELF_HOSTING.md).
