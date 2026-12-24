import { describe, expect, it } from "vitest";
import { CostMeter, PRICES, stepCostUsd } from "../src/agent/cost.js";

const opus = "anthropic/claude-opus-5-5";

describe("stepCostUsd", () => {
  it("prices input, output and cache tokens separately", () => {
    const cost = stepCostUsd(PRICES[opus]!, {
      inputTokens: 1_000_000,
      cachedInputTokens: 500_000,
      outputTokens: 100_000,
    });
    // 500k uncached at 4/M + 500k cached at 0.20/M + 100k output at 20/M
    expect(cost).toBeCloseTo(2 + 0.1 + 2, 6);
  });

  it("treats missing fields as zero", () => {
    expect(stepCostUsd(PRICES[opus]!, {})).toBe(0);
  });
});

describe("CostMeter", () => {
  it("stays open below the cap and aborts once it is crossed", () => {
    const meter = new CostMeter(opus, 1);
    meter.add({ inputTokens: 100_000, outputTokens: 10_000 }); // 0.60
    expect(meter.signal.aborted).toBe(false);
    expect(meter.total).toBeCloseTo(0.6, 6);

    meter.add({ inputTokens: 50_000, outputTokens: 15_000 }); // +0.50
    expect(meter.signal.aborted).toBe(true);
    expect(String(meter.signal.reason)).toContain("Cost cap of USD 1.00 reached");
  });

  it("refuses an unpriced model", () => {
    expect(() => new CostMeter("anthropic/claude-unknown", 1)).toThrow("No price for model");
  });
});

describe("Gemini pricing", () => {
  it("prices gemini-3.8-flash at its paid rate", () => {
    const cost = stepCostUsd(PRICES["google/gemini-3.8-flash"]!, { inputTokens: 1_000_000, outputTokens: 100_000 });
    expect(cost).toBeCloseTo(1.5 + 0.75, 6);
  });
});

describe("OpenRouter free pricing", () => {
  it("prices the listed free model at zero and still refuses unlisted ones", () => {
    expect(stepCostUsd(PRICES["openrouter/nvidia/nemotron-3.5-super-vl:free"]!, { inputTokens: 1_000_000, outputTokens: 1_000_000 })).toBe(0);
    expect(() => new CostMeter("openrouter/z-ai/glm-5.3:free", 1)).toThrow("No price for model");
  });
});
