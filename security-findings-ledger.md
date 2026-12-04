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

## Bedrock mode (2026-12-04) — new egress, new credential — NOT yet adversarially reviewed

| Concern | Control | Verification |
|---|---|---|
| Bedrock key leak | minted in-process by AWS's generator; memory only; redacted from relayed errors; never logged | tests `billing refusal … key never appears`, `upstream 400 … key redacted`; logs checked for the key |
| Wrong upstream | Bedrock mode never forwards to Anthropic/OpenAI, Claude login or not; count_tokens never passes through | test `a Claude login on a Claude id still goes to Bedrock` |
| Header relay | exactly four headers to mantle (key, content-type, accept, user-agent) | test `only four headers reach Bedrock` |
| Redirect | `redirect:"manual"`, 3xx refused (as H3) | code review; same pattern as H3 |
| Billing | metered per token to AWS; launcher prints tokens per model on exit | live 2026-12-04 |

Open: run `adversarial-code-review` over `src/chat.ts`, `src/bedrock.ts` and the Bedrock part of `src/bridge.ts` before relying on it for client work.

## Review history

| Date | Type | Scope | Families | Confirmed | FP | Bug log |
|---|---|---|---|---|---|---|
| 2026-10-09 | Baseline | today's changes (uncommitted on 2977f61) + launchers | Claude, OpenAI (Gemini not run: paid) | 14 confirmed, 19 downgraded, 1 contested | 3 | temp/bug-review-claude-code-codex-bridge-2026-10-09.md |

**Family yield 2026-10-09:** Claude hunters raised 46 of 50 raw findings (incl. every MEDIUM); Codex raised 4, all merged as
duplicates or downgraded to INFO; the validator found 3 the hunters missed (H35, H36, H37). Codex as referee killed the
three idle-timeout false positives.
