# changelog.d: the live changelog archive

One file per change. **This directory IS the archive**. Entries land here in the
same feature PR that ships the change, and stay. The `/changelog` page reads them
live (`GET /api/v1/changelog`), and the **daily changelog publisher** announces
whatever shipped in each nightly (every user-facing entry, not only features)
as ONE post per surface (Discord + the community forum), the morning after.
Nothing consolidates or clears this dir, and the publisher is **read-only**: it
has no repo write, no PR, no merge.
(Pre-cutover history lives frozen in `CHANGELOG.md`; the page reads both.)

**Why files, not a shared `CHANGELOG.md`:** one file per PR = no merge conflicts
when multiple agents/people land changes in parallel. (The `changesets` model.)

## Write it with the command

```
pnpm run new:changelog "<what changed for the person, one line>" [--docs <file>]
```

It works out what the lints check: `type:` from the branch (only CI, scripts
and docs: `internal`; compose or image only: `selfhost`; a `feat:` commit:
`feature`; `fix:`: `fix`), `scope:` from the module changed most, `date:`
today, and for a feature a `docs_target` heading that exists (where this
scope's features went, else the guide heading nearest the line). It runs the
prose rules before writing and `lint:changelog`, `changelog-names-ui`,
`staged-docs-reachable` and `lint:docs` (a feature changes `docs/`) after. `--type`, `--scope` and `--target` override.
A feature needs its user docs in a file (`--docs`). (#5761: these checks failed
more pushes than any other family.)

## Format

```
changelog.d/<short-slug>.md
---
type: feature        # pick by AUDIENCE, see the table below
scope: bundles       # optional, the area
date: 2026-06-17     # the day it shipped (used to group it on the /changelog page)
---
One user-facing line. Past tense, plain language, what changed for the user.
```

### Who is it for? Pick `type:` by audience, not by size of change

| `type:` | Who it is for | Where it goes |
|---|---|---|
| `feature` `improvement` `fix` `security` `performance` | everyone who uses Cobblr | the daily post (Discord + forum) and the changelog page |
| `selfhost` | people running their OWN instance: image provenance, upgrade behaviour, compose/env changes, backup and restore | the same post, under its own **Self-hosting** heading |
| `internal` | nobody outside this repo: the release job, CI, dev tooling, lints, worktrees | **announced nowhere.** Kept only so the repo's history records it |

The test is who benefits, not how big it was. "The container images now carry a
link to their source" is real news to a self-hoster and noise to everyone on the
hosted service, so it is `selfhost`, not a `feature`. "The nightly release works
when it runs on the deploy box" helps nobody but us, so it is `internal`.

Both of those shipped as user-facing entries on 2026-08-09, one of them under
"Features". `lint:changelog` now asks the question at PR time: an entry that reads
like maintainer plumbing but is typed for users fails with the choice above. And
since bugfixes never needed an entry at all, the cheapest answer for pure plumbing
is to write none.

**The exception is a security change.** A commit scoped `(security)`, or a change
to the files that decide who gets in (`scripts/lib/security-changelog.mjs` names
them), needs a `type: security` entry, even as a fix: someone on an older release
reads it to know they should move. `lint:changelog` holds this. A change to those
files that has nothing to do with security says why on a commit, in a line
`Not-security: <why>`, so nothing is announced that didn't happen. A commit
scoped `(security)` can't take that line: a test or doc that pins a security
rule is security work and carries an entry too (#9772). The entry
leads the release notes and the public changelog under a Security heading; every
reader takes its sections from `NOTE_SECTIONS` in that same file, never a list of
its own.

- **Every user-facing type is announced.** `feature`, `improvement` and `fix` all
  appear in the daily post and on the changelog page, grouped by type. Discord
  used to carry features only, which meant it said nothing at all on the ~30% of
  days that shipped no feature while the forum published a full day's work. Same
  entries, same day, both surfaces.
- **Pipeline noise is caught automatically too** by
  `scripts/publish/changelog-filter.mjs` (the canary channel, the release job, a
  new lint), the net for entries that did not declare an audience. An explicit
  `type:` always wins over the net.
- `announce:` is **obsolete** and ignored. It existed to opt a major fix into a
  features-only Discord feed. Harmless if present; stop adding it.
- `date:` → groups the entry on the page. Use the day you ship it. Missing → the
  entry shows under "Unreleased" until corrected.

## Staged docs (features only: write at merge, publish at release)

A `type: feature` entry ALSO carries the feature's user documentation, written
in the same PR while the feature is fresh
(docs/design-decisions/staged-docs-pipeline.md):

```
---
type: feature
scope: locations
date: 2026-07-09
docs_target: docs/user-guide/locations.md#Floor plan   # where the docs publish
---
One user-facing changelog line (as before).

## docs

The user-manual prose. Staged here; scripts/docs-flush.mjs publishes it into
the target section once this entry's last commit is LIVE on the release
surface, then stamps `docs_published:`.
```

- `docs_target: <path.md>#<heading>`: the path must exist, and the flush appends
  the prose at the end of that heading's section. For the user guide the path
  is the area's page, `docs/user-guide/<area>.md`, never the index
  `docs/USER_GUIDE.md`: `docs/user-guide/areas.json` maps each scope to its page,
  and `lint:changelog` names the page when an entry points at the index.
- Contributor-facing / internal features opt out explicitly:
  `docs_target: none (<reason>)`.
- A link in `## docs` may be written from the target page, from `changelog.d/` or
  from `docs/`; the flush rewrites it for the page it lands in, and
  `lint:changelog` refuses one that leads nowhere.
- **`## docs` and a real `docs_target` belong to `type: feature` only.** The
  flush walks features and nothing else, so the same section on an
  `improvement` or a `fix` is never read: it looks staged and is dead. Five of
  them were found sitting like that (2026-08-08), each naming a real
  `USER_GUIDE` section, none of the prose ever having reached the manual, and
  `docs-flush --dry-run` reporting "nothing to publish" the whole time. For a
  non-feature, write the docs **in the same commit** and say so:
  `docs_target: none (documented directly in docs/user-guide/<area>.md <section>)`.
  `lint:staged-docs-reachable` enforces it.
- **Updating an unshipped feature? Edit its staged entry's `## docs` in the
  same PR**. That is the point, because the docs stay fresh when they live in the
  diff. (The lint prints a nudge when your PR shares a scope with staged
  blurbs.)
- `docs_hold: <why>` in the frontmatter keeps the staged docs back although the
  code is live, for example while a container the text tells people to download
  is not public. Delete the line to let the flush publish it.
- `docs_published:` is stamped by the flush, so never write it by hand. After
  publish, doc corrections go straight to the target file.
- **A feature that names a control ships the control.** If the entry or its
  `## docs` says button, sheet, menu, picker, tab, toggle, card, chip or link,
  the same change must touch `web/src/`, `modules/*/src/ui/` or a bundle
  manifest. One entry promised "One button files everything waiting" from a
  commit that touched only the api, and the docs described a button nobody
  could press for nineteen days. When the control already exists (copy on an
  existing button, a wire behind it), say so where a reader sees it:
  `ui: none (<reason>)`, in the frontmatter or the body.
  `lint:changelog-names-ui` enforces it; improvements and fixes are out of scope.

## The PUBLIC docs site is tracked separately

`docs_target` and the flush only touch **this repo's** user guide (`docs/user-guide/`). The public
Docusaurus site (`CobblrHQ/docs`) has **no automatic wire to the changelog**, so a
feature here does not update a public page on its own. That site reconciles
against the changelog with its own report (`npm run docs:debt` there, which reads
`changelog.d/` and routes each user-facing entry to the pages it should update,
**keyed by `scope:`**, which is why `lint:changelog` now requires a scope on
every feature). So a good `scope:` on your entry is what keeps the public docs
from going stale, not just this repo's manual.

## Voice (enforced by `lint:changelog`)

Entries and their `## docs` bodies are user-facing writing: the one-liner feeds
`/changelog` and the Discord digest, and the docs body is spliced verbatim into
the public docs at release. Write like a person explaining their own product
plainly. The mechanical rules live in ONE place, `scripts/prose-rules.mjs`
(shared with the docs site's lint), and the gate applies them to every entry a
push touches. The short version: no em dashes; no candor-performance
(performed candour, or an intensifier standing in for evidence); no signposting
(announcing a point instead of making it); no rhetorical reframes; no
AI-marketing vocabulary. A false positive that survives review can
end its line with `<!-- prose-ok -->`.

## When (enforced by `lint:changelog`)

A **feature**, meaning a `feat:` commit, a new `modules/<name>/`, or a module
minor/major bump, must add an entry here. A **bundle** feature is exempt: its
manifest `changelog` bump *is* its entry (the digest reads bundle bumps too).
Bugfixes / chores / docs-only changes are exempt.

## Definition of done (agents + humans)

A feature PR carries three things, all backstopped by CI lints:
`lint:versions` (bump the version) · `lint:docs` (update `docs/`) ·
`lint:changelog` (add a `changelog.d/` entry). Do them as you ship, not when the
lint catches you.

## Slug

Name the file for the change (`bundle-overrides.md`, `8pm-digest.md`). The content,
not the name, is what ships; uniqueness just avoids collisions.
