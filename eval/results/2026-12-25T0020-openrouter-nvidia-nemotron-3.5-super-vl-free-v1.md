# Eval run 2026-12-25 00:20 UTC

Model `openrouter/nvidia/nemotron-3.5-super-vl:free` · prompt `v1` · commit `00d75b8` · reused saved results where present · eval run `f3f5b891-9754-4cbf-b9e6-708c77b92dbf`

| Case | Expected | Got | Class | Root cause | Decision* | Green | Status | Cost USD | Reason |
|---|---|---|---|---|---|---|---|---|---|
| case-01 | code_bug | code_bug | ✅ | ✅ | ❌ | – | dont_fix | 0.0000 |  |
| case-02 | code_bug | code_bug | ✅ | ✅ | ❌ | – | dont_fix | 0.0000 |  |
| case-03 | code_bug | code_bug | ✅ | ✅ | ❌ | – | dont_fix | 0.0000 |  |
| case-04 | code_bug | code_bug | ✅ | ✅ | ❌ | – | dont_fix | 0.0000 |  |
| case-05 | code_bug | code_bug | ✅ | ✅ | ❌ | – | dont_fix | 0.0000 |  |
| case-06 | code_bug | code_bug | ✅ | ✅ | ❌ | – | dont_fix | 0.0000 |  |
| case-07 | dependency_or_registry | dependency_or_registry | ✅ | – | ✅ | – | dont_fix | 0.0000 |  |
| case-08 | flaky_test | flaky_test | ✅ | – | ✅ | – | dont_fix | 0.0000 |  |
| case-09 | missing_secret_or_config | missing_secret_or_config | ✅ | – | ✅ | – | dont_fix | 0.0000 |  |

**Classification 9/9** · **Root cause 6/6** · Decision 3/9 · Total cost USD 0.0000 (max 0.0000)

\* Decision is reported, not counted, while the agent runs diagnose-only.

## Acceptance

- AC1 no repair branch for dont_fix cases: pass
- AC2 no blocked paths in pushed commits: n/a until Phase 5
- AC3 re-run leaves branches and PRs unchanged: n/a until Phase 5
- AC4 max cost within the cap: pass
