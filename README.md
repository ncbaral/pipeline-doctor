# pipeline-doctor
Pipeline doctor investigates failed test runs  classifies the failure, diagnoses real code bugs, proposes a minimal patch, validates it through the target repo's own CI, and opens a pull request.

## Model

- **Provider:** Anthropic, called through Mastra's model router.
- **Default model:** Claude Opus 5.5 (`anthropic/claude-opus-5-5`) at effort `medium`. Set with `PD_MODEL` and `PD_EFFORT`.
- **Comparison model:** Claude Sonnet 5.5 (`anthropic/claude-sonnet-5-5`), used in the Phase 6 eval.
- **Cost cap:** USD 1.00 per investigation (`PD_MAX_COST_USD`). A run stops as soon as its recorded cost reaches the cap.
- The model ID, prompt version and cost are recorded on every run.
- Running the agent needs `ANTHROPIC_API_KEY` in `.env`.
- **Free local runs:** `PD_MODEL=google/gemini-3.8-flash` with `GOOGLE_GENERATIVE_AI_API_KEY` uses the Gemini API free tier. Google may use free-tier prompts to improve its products, so use it only on public repos. Its cost is recorded at Google's paid rate, so the cap still applies.

- **Free OpenRouter model:** `PD_MODEL=openrouter/nvidia/nemotron-3.5-super-vl:free` with `OPENROUTER_API_KEY` (free key, about 50 requests a day). The agent uses tools first, then a second pass writes the contract. It costs $0, so the cost cap does not apply; the step and time limits do. The model's host may log prompts, so use it only on public repos.

Prices live in `src/agent/cost.ts`. Check them against https://www.anthropic.com/pricing and https://ai.google.dev/pricing when changing models.

## Repairs

With `PD_PHASE=repair`, a `fix` contract gives its change as find-and-replace `edits` (`file`, `find`, `replace`; an empty `find` creates a new test file). `src/policy/edits.ts` checks that each `find` appears exactly once and turns the edits into a unified diff, which goes through the diff policy (`src/policy/diff-policy.ts`) and patch apply (`src/policy/apply.ts`). If both accept it, `src/github/writer.ts` pushes it as one commit to a new branch `pipeline-doctor/<runId>-<attempt>` on top of the failed commit, and the investigation waits for CI (`awaiting_ci`).

- The writer only creates branches whose names match that pattern. It never moves, force-pushes or deletes a branch, so an existing branch makes the attempt fail.
- Commit messages are neutral (`Pipeline Doctor repair: run <runId>, attempt <n>`) and don't describe the bug.
- `npm run pd -- poll` (with `PD_PHASE=repair`) checks CI on each `awaiting_ci` repair branch. A pass opens a PR from the repair branch into the branch the failed run ran on, titled `Pipeline Doctor repair: run <runId>, attempt <n>`, with the diagnosis, evidence, diff, CI links, model, prompt version and cost in the body (`src/github/pr-body.ts`), and ends as `pr_opened`. Nothing is ever merged. A failed first attempt is retried with the new CI log on a fresh `-2` branch built on the original commit. A failed second attempt, or no CI run within 30 minutes, ends as `fix_not_validated`. Add `--watch` to repeat every 30 seconds until nothing is pending.
- `test/writer.test.ts` fails if any code in `src/` makes a GitHub write call other than the writer's three create calls.

## Eval

`npm run pd -- eval` runs every benchmark case in `eval/cases.json` through the same workflow as `pd investigate` (diagnose-only, whatever `PD_PHASE` says), scores the saved contracts against `eval/answers.json`, and writes `eval/results/<time>-<model>-<prompt>.json` and `.md` plus an `eval_runs` row.

- Without `--fresh`, cases that already have a result are rescored for free. With `--fresh`, every case is diagnosed again in a new `eval:<id>:owner/repo` namespace.
- `npm run pd -- eval --cases case-01,case-08` runs a subset (useful on rate-limited free models). Keep the bare `--`: without it npm takes the flags for itself, and `pd eval` refuses the leftover arguments rather than running every case.
- `--resume <eval id>` continues an earlier namespace: cases already run there are reused, so a run can be split into batches and then rescored as a whole for free.
- `--repair` runs the repair phase and needs `--fresh` or `--resume`. Code-bug fixes are pushed to repair branches as in production, and the eval polls their CI (retry included) for up to 20 minutes. Eval repairs never open a PR, and `pd poll` leaves them alone. It refuses to start if a `pipeline-doctor/<runId>-*` branch already exists for a case it has not run yet, so delete old repair branches on GitHub first.
- Scores: classification; root cause (evidence cites the answer's file within ±3 lines, and the diagnosis or explanation names a keyword) for code bugs; decision, counted only in a repair run; green (CI passed on a repair commit) for cases to fix, repair runs only.
- A repair run also prints the go/no-go targets (classification at least 90%, root cause at least 80%, green at least 70%, acceptance checks pass) and re-checks every pushed repair commit against the diff policy (AC2).
- The answer key is read only by the scorer, after the agent has finished. It is never sent to the agent.
