/**
 * USD per million tokens. Check https://www.anthropic.com/pricing and https://ai.google.dev/pricing
 * before changing. Gemini is priced at its paid rate from 2027-01-01 even when run on the free tier,
 * so the cap still holds and costs stay comparable; Gemini charges no extra for cache writes.
 * OpenRouter `:free` models are listed at zero, one by one, so an unlisted model is still refused.
 */
export interface Price {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

export const PRICES: Record<string, Price> = {
  "anthropic/claude-opus-5-5": { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
  "anthropic/claude-sonnet-5-5": { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
  "google/gemini-3.8-flash": { input: 1.5, output: 7.5, cacheRead: 0.15, cacheWrite: 1.5 },
  // Free on OpenRouter: the cap never trips, so the step and time limits bound these runs.
  "openrouter/nvidia/nemotron-3.5-super-vl:free": { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};

/** Token usage for one model step. inputTokens includes cached tokens. */
export interface StepUsage {
  inputTokens?: number;
  outputTokens?: number;
  cachedInputTokens?: number;
  cacheCreationInputTokens?: number;
}

export function priceFor(model: string): Price {
  const price = PRICES[model];
  if (!price) throw new Error(`No price for model ${model}. Add it to PRICES before running it.`);
  return price;
}

export function stepCostUsd(price: Price, usage: StepUsage): number {
  const cached = usage.cachedInputTokens ?? 0;
  const written = usage.cacheCreationInputTokens ?? 0;
  const uncached = Math.max(0, (usage.inputTokens ?? 0) - cached - written);
  const dollars =
    uncached * price.input +
    cached * price.cacheRead +
    written * price.cacheWrite +
    (usage.outputTokens ?? 0) * price.output;
  return dollars / 1_000_000;
}

export class CostCapError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CostCapError";
  }
}

/** Adds up cost per step and aborts the run once the cap is reached. */
export class CostMeter {
  private readonly price: Price;
  private readonly controller = new AbortController();
  private totalUsd = 0;

  constructor(
    readonly model: string,
    readonly capUsd: number,
  ) {
    this.price = priceFor(model);
  }

  get signal(): AbortSignal {
    return this.controller.signal;
  }

  get total(): number {
    return this.totalUsd;
  }

  add(usage: StepUsage): void {
    this.totalUsd += stepCostUsd(this.price, usage);
    if (this.totalUsd >= this.capUsd && !this.controller.signal.aborted) {
      const cap = this.capUsd.toFixed(2);
      const spent = this.totalUsd.toFixed(4);
      this.controller.abort(new CostCapError(`Cost cap of USD ${cap} reached (USD ${spent})`));
    }
  }
}
