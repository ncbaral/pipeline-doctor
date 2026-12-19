# pipeline-doctor
Pipeline doctor investigates failed test runs  classifies the failure, diagnoses real code bugs, proposes a minimal patch, validates it through the target repo's own CI, and opens a pull request.

## Model

- **Provider:** Anthropic, called through Mastra's model router.
- **Default model:** Claude Opus 5.5 (`anthropic/claude-opus-5-5`) at effort `medium`. Set with `PD_MODEL` and `PD_EFFORT`.
- **Comparison model:** Claude Sonnet 5.5 (`anthropic/claude-sonnet-5-5`), used in the Phase 6 eval.
- **Cost cap:** USD 1.00 per investigation (`PD_MAX_COST_USD`). A run stops as soon as its recorded cost reaches the cap.
- The model ID, prompt version and cost are recorded on every run.
- Running the agent needs `ANTHROPIC_API_KEY` in `.env`.

Prices live in `src/agent/cost.ts`. Check them against https://www.anthropic.com/pricing when changing models.
