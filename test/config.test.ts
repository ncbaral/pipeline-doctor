import { describe, expect, it } from "vitest";
import { ConfigError, loadConfig } from "../src/config.js";

const valid = { ANTHROPIC_API_KEY: "test-key", PD_TARGET_REPO: "owner/pipeline-doctor-sample" };

describe("loadConfig", () => {
  it("applies defaults", () => {
    const config = loadConfig(valid);
    expect(config.PD_MODEL).toBe("anthropic/claude-opus-5-5");
    expect(config.PD_EFFORT).toBe("medium");
    expect(config.PD_MAX_COST_USD).toBe(1);
  });

  it("names a missing variable clearly", () => {
    expect(() => loadConfig({ PD_TARGET_REPO: valid.PD_TARGET_REPO })).toThrow(
      "ANTHROPIC_API_KEY is missing",
    );
  });

  it("rejects invalid values", () => {
    expect(() => loadConfig({ ...valid, PD_EFFORT: "extreme", PD_MAX_COST_USD: "-1" })).toThrow(ConfigError);
  });
});
