# claude-code-codex-bridge

Run **Claude Code** on **GPT-6 Astra** (or any model your ChatGPT plan gives Codex), billed to your
**ChatGPT subscription** — not a per-token API key.

It is a small localhost bridge: Anthropic Messages API in (what Claude Code speaks), OpenAI
Responses API out (what the Codex backend speaks), authenticated with the login your **Codex CLI**
already holds. Same Claude Code — your skills, `CLAUDE.md`, subagents, tools — different brain.

```
claude ──► http://127.0.0.1:PORT (this bridge) ──► chatgpt.com/backend-api/codex   GPT models · your Codex CLI login
           per-session lock                     └─► api.anthropic.com             Claude models (hal-any/hal-astra only)
                                                                                    · claude's own login, forwarded unchanged
```

## Why this and not a router app

Router/proxy apps hold every prompt and every credential you give them. Source audits of two popular
ones found plaintext credential storage and disabled TLS verification. This bridge is built so there
is nothing to trust:

- **No API key. No token storage.** It reads `~/.codex/auth.json` (Codex CLI's own file) and never writes it.
- **127.0.0.1 only**, and every request needs a random per-session token — other local processes can't ride your session.
- **No dashboard, no tunnel, no root certificate, no telemetry, no dependencies.** Two source files and a Bun runtime.
- **Honest identity.** It tells OpenAI it is `claude-code-codex-bridge`. It does not impersonate Codex CLI.
- **No prompts, bodies or tokens are ever logged.** stderr gets warnings (usage 80/95%, upstream errors, unreachable
  hosts); `CCB_DEBUG=1` adds event *types*. Tokens never appear in errors. The `hal-*` launchers keep that stderr in
  `~/.claude/logs/claude-code-codex-bridge/bridge-YYYY-MM-DD.log` and print the session's warnings on exit.
- **Two upstream hosts, each with its own credential.** GPT requests go to `chatgpt.com` with eight fixed headers
  (the Codex login, account id, content type, accept, originator, user agent, and the `session-id`/`thread-id`
  cache route) — nothing from Claude Code is relayed. Claude requests (only in `hal-any`/`hal-astra`, and only when
  claude's own login arrives with them) go to `api.anthropic.com` **byte-for-byte**, with every header Claude Code
  sent except the bridge's lock (`x-ccb-token`) and hop-by-hop headers. The Codex login never goes to Anthropic; the
  Claude login never goes to OpenAI. Findings and accepted risks: `security-findings-ledger.md`.

Read it in an afternoon: `src/sse.ts` (SSE decoder), `src/translate.ts` (the mapping), `src/bridge.ts` (the server),
`src/usage.ts` (subscription usage), and for Bedrock mode `src/chat.ts` (Chat Completions mapping) and `src/bedrock.ts` (key, routes, tally).

## Requirements

- [Bun](https://bun.sh) ≥ 1.2
- [Codex CLI](https://github.com/openai/codex) logged in with **ChatGPT Plus or Pro** (`codex login`). Free plans authenticate but the model call fails.
- [Claude Code](https://docs.anthropic.com/en/docs/claude-code)

## Install

```bash
git clone https://github.com/nathanhouse/claude-code-codex-bridge.git ~/claude-code-codex-bridge
ln -s ~/claude-code-codex-bridge/cc-astra ~/.local/bin/cc-astra   # or any dir on your PATH
```

## Run

```bash
cc-astra                       # interactive Claude Code on gpt-6-astra
cc-astra -p "explain this repo" # one-shot
CCB_MODEL=gpt-5.6-terra cc-astra
```

Your normal `claude` command is untouched and still uses Anthropic. One provider per session: the
bridge is bound at launch; start a new session to go back.

**Resume Astra sessions with `cc-astra`, not `claude`.** A session records the model it ran on, so
`claude --resume` on an Astra session asks Anthropic for `gpt-6-astra` and fails with *"There's an
issue with the selected model"*. `cc-astra --resume` (picker), `cc-astra --resume <session-id>`, or
`cc-astra -c` all work. Going the other way — picking up a **Claude** session on Astra — is fine. Claude's own
thinking blocks are dropped when replayed to Astra (their signatures aren't ours). To keep the
reverse direction safe, the bridge does **not** emit thinking blocks by default — Anthropic verifies
thinking signatures and would reject the bridge's on resume. `CCB_THINKING=1` shows Astra's reasoning
summaries in the session at the cost of that transcript being Astra-only.

| Env | Default | Meaning |
|---|---|---|
| `CCB_MODEL` | `gpt-6-astra` | model for Opus/Sonnet-class requests |
| `CCB_SMALL_MODEL` | `gpt-5.6-luna` | model for Haiku-class requests (titles, summaries, subagents) — the cheap tier, to protect the Astra window |
| `CCB_SERVICE_TIER` | unset | sent as `service_tier`. The backend lists a "Fast" tier (`priority`, ≈2× speed, more usage) but in testing it echoed `default` and ran no faster from this client — so it's off unless you set it |
| `CCB_REASONING` | model default (`medium` for Astra) | reasoning effort: `low` · `medium` · `high` · `xhigh` · `max`. Lower = faster and cheaper; Claude Code's own budget hints are honoured when this is unset |
| `CCB_CONTEXT_TOKENS` | `872000` | the context window Claude Code should assume (it guesses 200K for unknown ids; the backend lists 272K default / 872K max and accepted 855K tokens in a live probe). Lower it for earlier compaction — the whole context is resent every turn, against your quota |
| `CODEX_HOME` | `~/.codex` | where Codex CLI keeps `auth.json` |
| `CCB_DEBUG` | unset | `1` logs upstream event types to stderr (never bodies) |
| `CCB_USAGE_FILE` | unset (`hal-*`: `~/.claude/state/codex-usage.json`) | latest subscription reading, written atomically (0600) for the status line and `ccw` |
| `CCB_CLAUDE` | `1` | `hal-astra` only: `0` = old GPT-only mode (local token as the bearer, no Claude passthrough) |
| `CCB_CLAUDE_HAIKU` | unset (`hal-any`: `1`) | Claude Haiku ids also go to Anthropic (otherwise Haiku-class → `CCB_SMALL_MODEL`) |
| `CCB_REQUIRE_CLAUDE_LOGIN` | unset (`hal-any`: `1`) | a Claude model without a Claude login → 401 "No Claude login reached the bridge", not a silent GPT stand-in |
| `CCB_ANTHROPIC_UPSTREAM` | `https://api.anthropic.com` | where Claude requests go — it receives your Claude login, so only `https://api.anthropic.com` is accepted (likewise `CCB_UPSTREAM`: only `https://chatgpt.com`) unless `CCB_ALLOW_TEST_UPSTREAMS=1` |
| `CCB_ALLOW_TEST_UPSTREAMS` | unset | `1` lets the upstream/base overrides point at a test server; never set it for real use |

**Launch-folder trust (review 2026-12-04):** the launchers run `bun --no-env-file`, so a `.env` in the folder you start from is not read; the bridge also refuses any upstream override that is not the real host. The Bedrock key minter runs in a private temp folder with `uv --no-config` and `python -I`, and gets only the `AWS_*`/`PATH`/`HOME` settings, so a cloned repo cannot swap the AWS key generator. Running the bridge by hand? Use `bun --no-env-file run src/bridge.ts` (`bun start` does).

Three harmless notices to expect from Claude Code: "not a model this version of Claude Code
recognizes" and "claude.ai connectors are disabled" on launch, and on exit "gpt-6-astra isn't
described by this version's model catalog… auto-compact keeps this session within…". The first two
are cosmetic. The third is Claude Code saying it had to *assume* a context window — the launcher
sets `CLAUDE_CODE_MAX_CONTEXT_TOKENS` to the real one (872K), which is the remedy the notice asks
for; it keeps printing the catalog part regardless.

## Switching models mid-session (`hal-any`, `hal-astra`)

`/model` in a `hal-any` or `hal-astra` session lists **Opus 5.5, Fable 5.1, Astra, Sol, Terra and Luna**, set by
the `modelPicker` the launcher passes with `--settings`. Or type the id: `/model gpt-5.6-sol`. Normal `hal` is unaffected.

| Launcher | Starts on | Background calls (titles, summaries) | Subagents | Use when |
|---|---|---|---|---|
| `hal-any` | **Opus 5.5** | Claude Haiku 5.5 (pinned) | follow the chosen model | you want `hal`, plus GPT one `/model` away |
| `hal-astra` | Astra | Luna | Astra | the session is mainly GPT |
| `hal` | Opus (direct) | Claude Haiku | Claude | you need Remote Control |

| Pick | Runs on | Billed to |
|---|---|---|
| Astra / Sol / Terra / Luna | Codex backend | ChatGPT subscription (credits once the week is spent) |
| Opus 5.5 / Fable 5.1 (and Haiku in `hal-any`) | `api.anthropic.com`, forwarded byte-for-byte | Claude subscription, through claude's own login |

**How Claude models get through.** Both launchers set **no** `ANTHROPIC_AUTH_TOKEN`, so Claude Code sends its own
claude.ai login to the base URL (documented gateway behaviour). The bridge's per-session lock rides in
`x-ccb-token` (`ANTHROPIC_CUSTOM_HEADERS`) and gates every request; it is stripped before anything is forwarded. The
bridge never reads, stores or logs the Claude login. Without a Claude login: `hal-any` refuses a Claude model (401,
says so); `hal-astra` and `cc-astra` answer it with the configured GPT model (the original behaviour).
`CCB_CLAUDE=0 hal-astra` restores the GPT-only mode.

**Why background calls are pinned in `hal-any`:** through a gateway, Claude Code runs background calls on the
**main** model unless `ANTHROPIC_DEFAULT_HAIKU_MODEL` names one — so after `/model` Astra they'd run on Astra.

Both launchers share one body in `~/.zshrc` (`_hal_bridge_launch`). The cost against plain `hal`: a gateway session
has **no Remote Control**, and the session depends on the bridge process. `CLAUDE_CODE_MAX_CONTEXT_TOKENS=872000`
sizes the GPT models only; Claude Code ignores it for a recognised Claude id, so Opus/Fable keep their full window.
Verified live 2026-10-09: Opus 5.5 answered through `hal-any`, 545K tokens from cache.

**Dry-running a launcher:** a fake `claude` on `PATH` does NOT intercept — `hal` runs Claude Code from its versions
folder — so a "dry run" starts a real session. Stub `_hal_vendor_launch` in a `zsh -ic` instead (it receives the
exact env and args), or use `cc-astra` with `CCB_DRY_RUN=1` (what `selftest.sh` does).

**Model validation:** a request with no `stream` field gets one JSON reply, as the Messages API defines. Before
2026-10-09 it got SSE, and `/model gpt-5.6-sol` failed with `undefined is not an object (evaluating
'dr.usage.input_tokens')`.

## Bedrock mode (`hal-bedrock`) — non-Claude models on AWS Bedrock

`CCB_PROVIDER=bedrock` turns the bridge into a translator for **AWS Bedrock mantle**: Anthropic Messages in,
**OpenAI Chat Completions** out to `https://bedrock-mantle.{region}.api.aws`. That is how Claude Code runs GLM, DeepSeek,
Kimi, Qwen, Mistral, GPT-OSS, Grok and GPT on Bedrock — mantle's `/anthropic` route serves Claude only.
**Billed per token to your AWS account. There is no subscription.**

```
claude ──► http://127.0.0.1:PORT (bridge, Bedrock mode) ──► bedrock-mantle.us-west-2.api.aws/{v1|openai/v1}/chat/completions
                                                              Bedrock API key minted from your AWS CLI login
```

- **Key:** at start-up the bridge mints a 12-hour Bedrock API key with AWS's official `aws-bedrock-token-generator`
  (`uv run --with aws-bedrock-token-generator==1.1.0`; a local SigV4 presign — no IAM change). It is held in memory only and
  minted again at 11 h or after a 401. It is never logged or written to disk, and is redacted from any error text.
  No AWS login means the bridge refuses to start and says why.
- **One upstream.** Nothing goes to Anthropic or OpenAI in this mode, even if a Claude login arrives. Only four
  headers leave: the key, content type, accept and user agent.
- **Routes:** `openai.*`, `xai.*` and `google.*` ids go to `/openai/v1`. Everything else goes to `/v1`. If a model answers
  "not supported on this route", the bridge retries on the other route once and remembers that for the session.
- **Frontier GPT (`openai.gpt-6-astra`, `gpt-5.6-terra`, `gpt-5.6-luna`)** refuse function tools on Chat Completions
  ("use /v1/responses"), so they go to mantle's **Responses API** (`/openai/v1/responses`) through the same mapper the
  Codex path uses, with `store:false`. GPT-OSS stays on Chat Completions.
- **Refused parameters:** when a model answers "Unsupported parameter: 'X'", the bridge drops X (or renames
  `max_tokens` → `max_completion_tokens`), retries, and remembers it for the session.
- **Tool calls** are buffered and sent as whole `tool_use` blocks when the reply ends (parallel calls included). Arguments
  that aren't valid JSON end the turn with an error rather than running an empty call.
- **Reasoning** (`reasoning_content`) is not shown. A reply that is *only* reasoning logs a warning to raise `max_tokens`.
- **Spend:** the launcher prints this session's tokens per model on exit (`GET /usage` while running).

| Env | Default | Meaning |
|---|---|---|
| `CCB_PROVIDER` | unset (Codex) | `bedrock` = this mode |
| `CCB_BEDROCK_REGION` | `us-west-2` | mantle region (also where the key is minted for); must look like an AWS region |
| `CCB_MODEL` / `CCB_SMALL_MODEL` | `zai.glm-5` / `zai.glm-4.7-flash` | used for Opus/Sonnet- and Haiku-class ids; Bedrock ids pass through |
| `CCB_MAX_OUTPUT` | `16000` in `hal-bedrock` | ceiling on output tokens sent upstream (Chat Completions and, for GPT, Responses); a positive whole number |
| `CCB_BEDROCK_BASE` | — | tests only: refused unless it is the real mantle host or `CCB_ALLOW_TEST_UPSTREAMS=1` |

Launchers (owner: `~/.zshrc` § HAL on AWS BEDROCK): `hal-bedrock [bedrock-id] [args]` (`/model` lists GPT-6 Astra, GPT-5.6 Terra and Luna, GLM-5,
DeepSeek V3.2, Kimi K2.5, Qwen3 Coder, Devstral 2, GPT-OSS 120B and Grok 4.6). `hal-bedrock-claude [profile-id]`
runs Claude on Bedrock through Claude Code's **built-in** Bedrock mode, with no bridge. Both are in `hal-pick` (11–16) and on the HAB + menu (right-click).
`GET /v1/models` on mantle (free) lists the ids your account can call.

Verified live 2026-12-04: a tool round-trip (call, result, answer) on `zai.glm-5`, `deepseek.v3.2`, `moonshotai.kimi-k2.5`,
`openai.gpt-oss-120b`, `xai.grok-4.6` (via `/openai/v1`), and `openai.gpt-6-astra` and `openai.gpt-5.6-luna` (via Responses). A real `hal-bedrock` session read a file and ran a
command (≈43K tokens). `hal-bedrock-claude` answered on Haiku 5.5.

## Prompt cache

GPT turns are cached only if the conversation reaches the same OpenAI machine each time. The backend routes by the
`session-id` header (what Codex CLI sends); the bridge sends Claude Code's session id there and as
`prompt_cache_key`. Without it (before 2026-10-09) a quarter of Astra turns paid full price; with it, 98–100% is
served from cache from the second turn. Check it:

- **Status line:** `⚡98%` = share of the last reply served from cache (green ≥ 80%). Red several turns running
  while you're active = routing broken. (`commands/hal/statusline-setup.md` § Astra.)
- **Report:** `bun ~/.claude/utils/astra-cache-report.ts [days]` — hit rate, "fast misses", credits per model,
  ✅ Healthy / ⚠ NOT healthy.

## Usage and limits

The backend reports your subscription usage on every reply (`x-codex-*` headers). The bridge
keeps the latest reading:

- The launchers print one line when the session ends — e.g. `ChatGPT pro usage: 7% of the 1-week window (resets in 4d 3h)`.
- It warns on stderr the first time you cross **80%** and **95%**. `cc-astra` shows that in the terminal; the `hal-*`
  launchers keep it in the daily bridge log and repeat the session's warnings on exit. Live, use the status line's
  `GPT wk` bar (`hal-*` start-up also prints the last reading).
- `bun run src/usage.ts` (or `--json`) checks without starting a session — it costs one minimal
  completion (a few tokens), because only real completions carry the headers.
- `GET http://127.0.0.1:PORT/usage` (with the session token) while the bridge is running.
- Set `CCB_USAGE_FILE=/path/to/usage.json` and the bridge writes the latest reading there
  (atomically, numbers only, mode 0600) so a dashboard can show it without spending anything.

When the limit is hit the backend answers 429; the bridge passes on `retry-after` and the reset time.

## Verify it

```bash
bash selftest.sh          # unit tests + launcher dry-run on a simulated clean machine; no network
bash selftest.sh --live   # + one text reply and one tool round-trip on your subscription
```

## What it does and doesn't do

- **Does:** streaming, tool use (parallel calls included), tool results, images in user turns (base64
  JPEG/PNG/GIF/WebP), thinking → `reasoning`, usage accounting (cached tokens mapped so Claude Code's
  context tracking works), refusals, clean errors on every failure path.
- **Doesn't:** enforce `max_tokens` (the Codex backend rejects an output ceiling — you get
  `stop_reason: "max_tokens"` only when the backend stops itself); relay images inside tool results
  (`[image omitted]`); refresh the login (the token lives ~10 days and Codex CLI refreshes it whenever
  you use Codex — if you see *"Run: codex login"*, run it); `/v1/messages/count_tokens` for GPT models is a
  deliberate over-estimate (for Claude models it's Anthropic's exact count).

## The honest caveats

- **OpenAI does not officially support relaying a ChatGPT subscription through a non-OpenAI client.**
  This is personal, local use. Consider running it on a **separate ChatGPT account** from the one your
  work lives on.
- The Codex backend endpoint is **undocumented** and can change any week. The self-test tells you the
  moment it does.
- GPT-6 Astra is a frontier model: on a Plus plan you will hit the 5-hour window faster than you expect.
  `CCB_SMALL_MODEL` helps.

## Licence

MIT — Nathan House.
