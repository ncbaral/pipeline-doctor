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
