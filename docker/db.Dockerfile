# Cobblr's Postgres image: Postgres 18 + pgvector, and it UPGRADES ITS OWN
# DATA DIRECTORY (see docker/db-auto-upgrade.sh).
#
# Why we build our own at all: pgvector publishes only Debian-based images
# (pgvector/pgvector:pg18) — there is no official Alpine tag. Swapping the base
# OS (musl → glibc) under an EXISTING data dir risks index-collation drift, so
# we stay on the Alpine base our data dirs were created under and add the
# extension ourselves. Same libc, same collation → truly drop-in.
#
# Why it carries TWO majors: a major Postgres bump was the one update an
# instance could not take by itself — the server refuses to start on an older
# data dir. Shipping the previous major's binaries lets the entrypoint run
# pg_upgrade on boot, so a self-hosted instance's `docker compose pull` is all
# it ever needs. Alpine 3.24 packages postgresql17 at 17.10, the exact version
# our clusters were created by.
#
# pgvector is compiled from a pinned source tag FOR BOTH MAJORS — pg_upgrade
# needs every extension present on both sides of the upgrade, or it aborts.
# clang/llvm MUST match the LLVM postgres itself was built against, or the JIT
# bitcode pgvector emits won't load, and pgxs calls that exact clang by name.
# So each build READS the major from that server's own pg_config (its CLANG=
# clang-NN) and installs clangNN + llvmNN-dev to match. A pinned clang21 broke
# the 2026-12-14 self-host publish: the postgres:18-alpine3.24 tag was rebuilt
# against LLVM 22 under the same name, and make asked for a clang-22 that was
# not there. An unreadable major stops the build here, saying so.
#
# The base tag is PINNED to a specific Alpine. An unpinned `18-alpine` can move
# to a new Alpine with a different LLVM major and break the pgvector build
# silently — the exact failure this comment block warns about.
FROM postgres:18-alpine3.24

ARG PGVECTOR_VERSION=v0.8.6

COPY docker/llvm-major.sh /usr/local/bin/llvm-major.sh

# ── pgvector for the CURRENT major (the image's own /usr/local tree) ──
RUN set -eux; \
    llvm=$(/usr/local/bin/llvm-major.sh pg_config); \
    apk add --no-cache --virtual .build-deps \
        build-base \
        "clang${llvm}" \
        "llvm${llvm}-dev" \
        git; \
    git clone --branch "${PGVECTOR_VERSION}" --depth 1 \
        https://github.com/pgvector/pgvector.git /tmp/pgvector; \
    make -C /tmp/pgvector OPTFLAGS="" install; \
    rm -rf /tmp/pgvector; \
    apk del .build-deps

# Sanity: the control file must be present for `CREATE EXTENSION vector`.
RUN test -f "$(pg_config --sharedir)/extension/vector.control"

# ── the PREVIOUS major's server + pgvector, so pg_upgrade can read an old
#    cluster. Adds ~90MB; the alternative is an instance that cannot update. ──
RUN set -eux; \
    apk add --no-cache postgresql17 postgresql17-client; \
    apk add --no-cache --virtual .build-deps17 \
        build-base \
        git \
        postgresql17-dev; \
    llvm=$(/usr/local/bin/llvm-major.sh /usr/libexec/postgresql17/pg_config); \
    apk add --no-cache --virtual .llvm-deps17 "clang${llvm}" "llvm${llvm}-dev"; \
    git clone --branch "${PGVECTOR_VERSION}" --depth 1 \
        https://github.com/pgvector/pgvector.git /tmp/pgvector17; \
    make -C /tmp/pgvector17 OPTFLAGS="" PG_CONFIG=/usr/libexec/postgresql17/pg_config install; \
    rm -rf /tmp/pgvector17; \
    apk del .llvm-deps17 .build-deps17

RUN test -f "$(/usr/libexec/postgresql17/pg_config --sharedir)/extension/vector.control"

COPY docker/db-auto-upgrade.sh /usr/local/bin/db-auto-upgrade.sh
# The dump loop rides in the same image because the backup sidecar IS this image
# (it needs pg_dumpall, and a pinned client against a newer server dumps nothing).
# It used to be a 40-line entrypoint string in each compose file, four copies that
# had already diverged; see the script's header.
COPY docker/backup-loop.sh /usr/local/bin/backup-loop.sh
RUN chmod +x /usr/local/bin/db-auto-upgrade.sh /usr/local/bin/backup-loop.sh
# The loop reads BACKUP_AT in BACKUP_TZ and refuses a zone it cannot find, so
# the zone files are a dependency of the loop, not of the base image's choices.
# `test -f` makes a base that drops them fail here, at build, not at 03:00.
# GNU gzip, not busybox's: the loop dumps with --rsyncable so an off-box copy
# stores only what changed since last night (backup-loop.sh, guarantee 8).
# flock keeps an operator's --once from dumping beside the loop (guarantee 9).
RUN apk add --no-cache tzdata gzip && test -f /usr/share/zoneinfo/America/New_York \
  && gzip --rsyncable -c </dev/null >/dev/null && command -v flock >/dev/null

ENTRYPOINT ["/usr/local/bin/db-auto-upgrade.sh"]
CMD ["postgres"]
