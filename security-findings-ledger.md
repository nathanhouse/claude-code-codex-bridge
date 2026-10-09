# Security findings ledger — claude-code-codex-bridge

One row per finding, carried across reviews. Full detail lives in the bug log for each review
(`~/.claude/temp/bug-review-claude-code-codex-bridge-{date}.md`). Statuses: FIXED · FIX-UNVERIFIED · PROPOSED · OPEN · ACCEPTED (incl. FALSE_POSITIVE).
SLA (review-by from adjusted severity): HIGH 7 d · MEDIUM 30 d · LOW 90 d.

## Open (awaiting Nathan's choice, review 2026-10-09)

| ID | Severity | Finding | Location | Origin family | Validator | Referee | Review-by |
|---|---|---|---|---|---|---|---|
| H27 | MEDIUM — **PROPOSED (Tier-C)** | Local bridge token forwarded to api.anthropic.com when a request carries x-api-key alongside the local bearer (token mode + apiKeyHelper) | src/bridge.ts hasClaudeLogin / claudePassthrough | Claude | VERIFIED | DOWNGRADED | 2026-11-08 |
| H3 | LOW — **PROPOSED (Tier-C)** | Credential-bearing upstream fetches follow redirects | src/bridge.ts callUpstream / claudePassthrough | Claude | OVERSTATED | DOWNGRADED | 2027-01-07 |
| H13/H15/H16/H18/H19/H22/H29/H30/H33/H14/H35 | LOW | Diagnostics, stale comments and test gaps — see bug log | various | Claude | VERIFIED/OVERSTATED | CONFIRMED/DOWNGRADED | 2027-01-07 |
| H7 | INFO | Local lock in ANTHROPIC_CUSTOM_HEADERS may also be sent on Claude Code's direct api.anthropic.com calls (fast-mode / WebFetch checks) — unverified | launcher | Claude | OVERSTATED | CONTESTED | — |

## Proposed (Tier-C — awaiting Nathan)

- **H27** — in `claudePassthrough`, skip any header whose value contains the local lock (`if (v.includes(cfg.localToken)) continue;`), plus a test with `Authorization: Bearer <lock>` + `x-api-key`.
- **H3** — `redirect: "error"` on the `callUpstream` and `claudePassthrough` fetches; a 3xx becomes a 502.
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
| H20/H21/H32/H22 | README + bridge.ts comments contradicted the code | README security/routing/env/usage sections rewritten; comments updated; spec + router + decisions + handover updated | read-through against code; 8-header count checked against callUpstream | A |

Suite after fixes: 90 pass · `tsc -p .` clean · `selftest.sh` passes.

## Review history

| Date | Type | Scope | Families | Confirmed | FP | Bug log |
|---|---|---|---|---|---|---|
| 2026-10-09 | Baseline | today's changes (uncommitted on 2977f61) + launchers | Claude, OpenAI (Gemini not run: paid) | 14 confirmed, 19 downgraded, 1 contested | 3 | temp/bug-review-claude-code-codex-bridge-2026-10-09.md |

**Family yield 2026-10-09:** Claude hunters raised 46 of 50 raw findings (incl. every MEDIUM); Codex raised 4, all merged as
duplicates or downgraded to INFO; the validator found 3 the hunters missed (H35, H36, H37). Codex as referee killed the
three idle-timeout false positives.
