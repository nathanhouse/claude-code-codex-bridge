# Security findings ledger — claude-code-codex-bridge

One row per finding, carried across reviews. Full detail lives in the bug log for each review
(`~/.claude/temp/bug-review-claude-code-codex-bridge-{date}.md`). Statuses: FIXED · FIX-UNVERIFIED · PROPOSED · OPEN · ACCEPTED (incl. FALSE_POSITIVE).
SLA (review-by from adjusted severity): HIGH 7 d · MEDIUM 30 d · LOW 90 d.

## Open (awaiting Nathan's choice, review 2026-10-09)

| ID | Severity | Finding | Location | Origin family | Validator | Referee | Review-by |
|---|---|---|---|---|---|---|---|
| H13/H15/H16/H18/H19/H22/H29/H30/H33/H14/H35 | LOW | Diagnostics, stale comments and test gaps — see bug log | various | Claude | VERIFIED/OVERSTATED | CONFIRMED/DOWNGRADED | 2027-01-07 |
| H7 | INFO | Local lock in ANTHROPIC_CUSTOM_HEADERS may also be sent on Claude Code's direct api.anthropic.com calls (fast-mode / WebFetch checks) — unverified | launcher | Claude | OVERSTATED | CONTESTED | — |

## Proposed (Tier-C)

- **H7** — unverified (docs silent): whether Claude Code also sends `ANTHROPIC_CUSTOM_HEADERS` on its direct api.anthropic.com checks. Low stakes: the lock only opens 127.0.0.1.

## Accepted risks

| ID | Disposition | Rationale |
|---|---|---|
| H10, H11, H23 | FALSE_POSITIVE | "Bun's 10 s idleTimeout kills passthrough / aggregate replies": the validator and referee both rejected it; Bun 1.3.9 did not reproduce it (see H37, latent). |
| H2, H5, H8, H9, H17, H24, H25, H31, H34, H37 | ACCEPTED (INFO) | Defence in depth or latent; each requires a same-user local actor or a future format change. Rationale per item in the bug log. |

## Fixed

| ID | Finding | Fix | Verification | Tier |
|---|---|---|---|---|
| H17 (+H8) | `python -c` put the launch folder on sys.path → a repo file replaced the AWS token generator | minter runs in a private 0700 temp folder with `python -I` (src/bedrock.ts) | live red→green: booby-trapped folder → old code `SHADOWED`, new code real key | C (Nathan: "You can fix it if you want") |
| H18 | uv read the launch folder's uv.toml/pyproject index | `uv --no-config` + private cwd + UV_*/PIP_* stripped | covered by the same live probe; test `H4/H18: the minter gets AWS settings only` | C |
| H19 (+H1/H14) | Bun's `.env` auto-load could redirect the Bedrock key; region/base unvalidated | launchers `bun --no-env-file` (~/.zshrc 508/611, cc-astra, `bun start`); `checkCliEnv()` refuses a non-mantle base, a non-region, a bad CCB_MAX_OUTPUT before minting | red→green tests `H19: …` (3); live: `.env` with an attacker base → refused at start | C |
| M1 | Same vector could redirect the Codex token / Claude login (all modes, pre-existing) | `checkCliEnv()` pins CCB_UPSTREAM to https://chatgpt.com and CCB_ANTHROPIC_UPSTREAM to https://api.anthropic.com (test hosts need CCB_ALLOW_TEST_UPSTREAMS=1) | red→green test `M1: …` | C |
| H4/H10 | Minter inherited the whole env (bridge lock, other secrets) | `mintEnv()` allowlist: PATH, HOME, USER, TMPDIR, LANG, AWS_* | red→green test `H4/H18: …` | B |
| H12 | Key mint had no timeout | 30 s deadline, child killed, clear error | red→green test `H12: …` | B |
| M2 | CCB_MAX_OUTPUT not applied to GPT on Bedrock | `max_output_tokens = min(asked, cap)` on the Responses path (Codex path unchanged) | red→green test `M2: …` | B |
| H28 | Done-only args skipped maxArgBytes on the deferred-name path | cap checked before emit (translate.ts itemDone) | red→green test `H28: … deferred-name path` | B |
| H4 (+H13) | count_tokens had no body cap; any fault mislabelled "invalid JSON" | shared `readCapped()`; passthrough moved out of the JSON catch | red→green test `H4: count_tokens over the body cap → 413` | B |
| H1 | hal-any silently answered Claude models with GPT when no Claude login arrived | `requireClaudeLogin` (`CCB_REQUIRE_CLAUDE_LOGIN=1` from hal-any) → 401 with a clear message | red→green tests (2) + live through the real launcher (stubbed final launch) | B |
| H36 | hal-any background calls followed the main model (Opus/Astra) | `ANTHROPIC_DEFAULT_HAIKU_MODEL=claude-haiku-5-5` in hal-any | launcher env verified with stubbed `_hal_vendor_launch`; id confirmed in docs + transcripts | B |
| H12/H35 | Bridge warnings deleted with a temp file | stderr appended to `~/.claude/logs/claude-code-codex-bridge/bridge-YYYY-MM-DD.log` (0600); session warnings printed on exit; dead-bridge notice | stub run: log kept, no process left | B |
| H6 | No trap — Ctrl-C at start-up orphaned the bridge | `localtraps` + INT/TERM/HUP trap kills it | live: fake bridge running before a self-SIGINT during start-up, gone after; launcher returned 130 | B |
| H27 | Local lock could reach Anthropic (lock bearer + x-api-key) | passthrough skips any header whose value contains the lock — Tier-C, applied on Nathan's go (option A) | red→green test `H27: no header carrying the local lock is forwarded` | C |
| H3 | Credential-bearing fetches followed redirects | `redirect: "manual"` on both; a 3xx → 502 "answered with a redirect; refused" (reason kept, not rewrapped as unreachable) | red→green test `H3: a redirect … is refused, not followed` (Claude + GPT paths, asserts nothing reached the target) | C |
| H20/H21/H32/H22 | README + bridge.ts comments contradicted the code | README security/routing/env/usage sections rewritten; comments updated; spec + router + decisions + handover updated | read-through against code; 8-header count checked against callUpstream | A |

Suite after fixes: 92 pass · `tsc -p .` clean · `selftest.sh` passes.

## Open — Bedrock-mode review 2026-12-04

The four HIGHs (one cause: trusting the launch folder) are FIXED — see Fixed below. Context from Nathan (2026-12-04): HAL's
launchers start from `~/.claude` (the HAB + menu sets `cwd: ~/.claude`), his own trusted environment, so the practical
risk to him was low; the severity stands for anyone who runs the public repo inside a cloned project, and for any HAL
session started in a third-party clone. It was fixed because the fix was small (Nathan: "You can fix it if you want").
One side effect found while checking: `~/.claude/.env` (Mailchimp PoC key) was being loaded into every bridge process
and passed to the minter; `--no-env-file` + the minter's env allowlist stop both.

| ID | Severity | Finding | Location | Origin family | Validator | Referee | Review-by |
|---|---|---|---|---|---|---|---|
| H5/H11 | LOW | Every 401/403 forces a new mint, no cool-down | src/bridge.ts:726 | Claude | VERIFIED | CONFIRMED | 2027-03-04 |
| H2, H3/H9 | LOW | No spend ceiling / model allowlist; generator fetched without hashes (now from PyPI only — `--no-config` blocks repo-supplied indexes) | src/chat.ts:145, src/bedrock.ts:20 | Claude | OVERSTATED | DOWNGRADED | 2027-03-04 |
| H6, H7/H13, H15, H20, H21, H22, H23, M3 | INFO | Audit trail, in-stream redaction, stderr relay, length-stopped tool calls, tool_choice drop, buffering, tally on aborted streams — see bug log | various | Claude/OpenAI | mixed | CONFIRMED/DOWNGRADED | — |

## Bedrock mode (2026-12-04) — controls in place before the review

| Concern | Control | Verification |
|---|---|---|
| Bedrock key leak | minted in-process by AWS's generator; memory only; redacted from relayed errors; never logged | tests `billing refusal … key never appears`, `upstream 400 … key redacted`; logs checked for the key |
| Wrong upstream | Bedrock mode never forwards to Anthropic/OpenAI, Claude login or not; count_tokens never passes through | test `a Claude login on a Claude id still goes to Bedrock` |
| Header relay | exactly four headers to mantle (key, content-type, accept, user-agent) | test `only four headers reach Bedrock` |
| Redirect | `redirect:"manual"`, 3xx refused (as H3) | code review; same pattern as H3 |
| Billing | metered per token to AWS; launcher prints tokens per model on exit | live 2026-12-04 |

Reviewed 2026-12-04; the HIGHs are fixed (see Fixed). Suite after fixes: 123 pass · `tsc` clean · `selftest.sh` passes · live Bedrock call through the launcher path OK.

## Review history

| Date | Type | Scope | Families | Confirmed | FP | Bug log |
|---|---|---|---|---|---|---|
| 2026-10-09 | Baseline | today's changes (uncommitted on 2977f61) + launchers | Claude, OpenAI (Gemini not run: paid) | 14 confirmed, 19 downgraded, 1 contested | 3 | temp/bug-review-claude-code-codex-bridge-2026-10-09.md |
| 2026-12-04 | Delta (Bedrock mode, df0a9df..9605b7c) | src/bedrock.ts, chat.ts, bridge.ts, translate.ts + launchers | Claude, OpenAI (Gemini not run: D1 = subscriptions only) | 26 raw → 4 HIGH (one root cause), 8 LOW, rest INFO; 15 confirmed/upgraded, 10 downgraded | 1 (H16, off-topic) | temp/bug-review-claude-code-codex-bridge-2026-12-04.md |

**Family yield 2026-10-09:** Claude hunters raised 46 of 50 raw findings (incl. every MEDIUM); Codex raised 4, all merged as
duplicates or downgraded to INFO; the validator found 3 the hunters missed (H35, H36, H37). Codex as referee killed the
three idle-timeout false positives.

**Family yield 2026-12-04:** every HIGH came from the Claude lenses (credential and routing), three reproduced live by the
hunters and again by the validator. The Codex hunter's findings (buffering, parsing) all ended at INFO. The validator added
M1 (the pre-existing token-redirect sibling, the most serious finding) and M2/M3. Codex as referee confirmed all four HIGHs and
upgraded H1/H14; it rejected H16 (off-topic).
