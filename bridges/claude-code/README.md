# claude-code-bridge

Point your self-hosted Cobblr at your own Claude subscription. The bridge is a
single-file Node service that exposes an **Ollama-compatible** and an
**OpenAI-v1-compatible** HTTP endpoint backed by the headless `claude` CLI, so
Cobblr's existing "local server" AI provider works with it out of the box: no
API key, no metered billing, your subscription does the work.

Spec + design decisions: [`docs/design-decisions/claude-code-bridge-provider.md`](../../docs/design-decisions/claude-code-bridge-provider.md).

**Running Cobblr with Docker?** This same program ships as an optional
container with its own provider; use that and install nothing:
[SELF_HOSTING.md](../../SELF_HOSTING.md#ai-with-your-claude-subscription-optional).

Every call runs `claude` in a throwaway folder with no shell, file, web or other
built-in tool; a photo request may read its own photo and nothing else, and
Cobblr's tools arrive only through the MCP relay. This needs Claude Code 2.1.248
or newer (`claude --restricted`).

## Check the limits

`node self-check.mjs` makes two model calls on your account and says PASS or FAIL:
a photo and a tool request, each also asked to read a file it must not reach.
A run gets a few named variables and nothing else from the server's
environment; `BRIDGE_PASS_ENV` adds names.

## In the container

The helper image carries no Claude Code: with `BRIDGE_CLI_DIR` set, the server
downloads the pinned version from npm into that folder on start (`install.mjs`).

## The terms line (read this first)

A personal subscription powering a **personal, single-tenant instance** is
personal use. Do **not** use a bridge as the engine behind a hosted or
multi-tenant deployment, and do not share one subscription across tenants:
that is what API keys are for.

One more caveat: **all AI runs as whoever logged the CLI in** on the bridge
host. One login, one identity.

## Install

Requirements: Node 20+, the [`claude` CLI](https://claude.com/claude-code)
installed **and logged in** on the host (`claude login`). The bridge must run
on that host (the login lives in `~/.claude`); never inside the Cobblr api
container.

**Install the CLI with the native build (`claude install`), as the same user the
bridge runs as** — not a root `sudo npm i -g @anthropic-ai/claude-code` while the
service runs as someone else. A root-owned global binary can't be written by a
non-root service user, so claude's auto-updater silently fails ("Auto-update
failed") and the CLI rots stale until a version skew breaks it. The native build
installs under `~/.local/bin` (user-owned) and updates itself. `/health` reports
the running `cli:` version so you can spot a stuck one.

```sh
# from a cobblr-core checkout
node bridges/claude-code/bridge.mjs            # foreground, port 8766
# or install the systemd unit (edit User= first):
sudo cp bridges/claude-code/claude-code-bridge.service /etc/systemd/system/
sudo systemctl enable --now claude-code-bridge
```

Check it:

```sh
curl -s http://localhost:8766/health | jq
# { ok, cli: "2.x (Claude Code)", login: "ok" | "unknown" | "needed",
#   queue: {active, waiting}, cache: {entries, hits}, last_rate_limit, calls }
```

`login` starts as `unknown` and reflects what the bridge has actually
observed: it flips to `ok` on the first successful call and to `needed` if a
call fails on auth: the health endpoint never guesses.

## Point Cobblr at it

In Cobblr: **Configuration → AI** (or a personal AI connection) → add a
**local server** provider with base URL `http://<bridge-host>:8766`. The
connection test hits `/api/tags` and passes. Model names are mapped loosely:
anything containing `haiku`/`sonnet`/`opus` picks that tier; anything else
uses the bridge's default (`BRIDGE_MODEL`, default `sonnet`).

Egress note: on the `lan` egress policy (typical self-host) a LAN or tailnet
bridge URL just works. On `strict`, an operator-configured bridge URL must be
treated as trusted infra (same precedent as the barcode resolver).

## Auth

Set `BRIDGE_TOKEN` (use an `EnvironmentFile` with mode 600, never a literal in
the unit) and every `/api/*` + `/v1/*` route requires
`Authorization: Bearer <token>`. `/health` stays open for liveness. Keep the
bridge LAN/tailnet-only regardless.

## What Cobblr gets

- **Chat / Ask Cobb** including real tool use: the per-request MCP relay
  (`mcp:{token, workspace}`) makes Claude read that caller's workspace through
  Cobblr's own MCP endpoint.
- **Vision** (photo identify): images ride as base64 / data-URIs and are read
  from temp files.
- **Strict JSON** (`format:"json"` / `response_format: json_object`): fenced or
  chatty replies are stripped to the JSON value; an invalid reply gets ONE
  repair retry, then a classified `bad_output` error, never a mangled blob.
- **A response cache** (content-hash over model+format+messages, 15 min TTL by
  default) so identical identify/authoring calls do not spend a second
  subscription call.
- **A serialized queue** (`BRIDGE_CONCURRENCY`, default 2) so a scan burst
  queues instead of forking twenty CLI processes.

## When it degrades (classified, never silent)

| What happened | HTTP | `error.code` | Cobblr should show |
|---|---|---|---|
| Host needs `claude login` | 503 | `auth_required` | "bridge needs login" |
| Usage window exhausted | 429 (+`retry-after`) | `rate_limited` | "AI resting until <time>" |
| Model not on this plan | 400 | `model_unavailable` | fall back to default model |
| Call hung past the watchdog | 504 | `timeout` | transient failure |
| Queue at its bound | 429 | `queue_full` | retry with backoff |
| Model would not produce valid JSON | 502 | `bad_output` | identify-miss |
| `claude` not installed | 503 | `cli_missing` | "bridge misconfigured" |

In practice a heavy scanning session on Sonnet does not come close to a
subscription window; the classification exists so that when anything does
happen, it is named, not silent.

## Not supported

- Embeddings (`/api/embeddings`, `/v1/embeddings` return 501): point
  embeddings at a real embedder.
- Token counts: `claude -p` does not surface them; usage reports as 0 and
  Cobblr bills nothing.

## Streaming

`stream: true` on `/v1/chat/completions` streams for real: the response opens
before the model runs and each delta is written as it arrives, so a caller sees
words appear instead of waiting for the whole answer. It runs the CLI with
`--output-format stream-json --include-partial-messages` and forwards the text
deltas as OpenAI `chat.completion.chunk` frames.

Earlier versions accepted `stream: true` and answered it by awaiting the entire
reply, then emitting it as a single chunk: a stream in shape only, indis-
tinguishable to the caller from a long silence followed by everything at once.

Not streamed: JSON-mode replies (parsed whole, and possibly repaired by a second
call, so half a value is worse than none) and cache hits (already written, and
pretending otherwise would misreport where the answer came from). Both still
answer in the shape the caller asked for, as one chunk.

A failure AFTER the first delta cannot become a status code, since the headers
are already out. It is written into the stream and the stream is ended, so a
caller never waits on a socket that will not speak again.

Requests whose response closes before completion leave the queue immediately,
or stop their running CLI and its children. JSON mode accepts both
`format: "json"` and an object schema; both clean fenced replies and retry
invalid JSON once. The schema is included in the prompt, and distinct schemas have distinct
cache entries. Cobblr validates the returned shape separately.

For the compose helper's operator workspace allow-list and 512 MB temporary
storage limit, see [the operator guide](../../docs/operations/claude-subscription-helper.md#choose-which-workspaces-may-use-your-plan).
