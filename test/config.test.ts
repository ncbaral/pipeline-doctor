import { describe, expect, it } from "vitest";
import { ConfigError, loadDatabaseConfig, loadGitHubConfig, loadModelConfig } from "../src/config.js";

describe("loadModelConfig", () => {
  it("applies defaults", () => {
    const config = loadModelConfig({ ANTHROPIC_API_KEY: "test-key" });
    expect(config.PD_MODEL).toBe("anthropic/claude-opus-5-5");
    expect(config.PD_EFFORT).toBe("medium");
    expect(config.PD_MAX_COST_USD).toBe(1);
  });

  it("names a missing variable clearly", () => {
    expect(() => loadModelConfig({})).toThrow("ANTHROPIC_API_KEY is missing");
  });

  it("rejects invalid values", () => {
    expect(() => loadModelConfig({ ANTHROPIC_API_KEY: "k", PD_EFFORT: "extreme" })).toThrow(ConfigError);
  });

  it("requires the Google key for a Gemini model, and not the Anthropic one", () => {
    const env = { PD_MODEL: "google/gemini-3.8-flash" };
    expect(() => loadModelConfig(env)).toThrow("GOOGLE_GENERATIVE_AI_API_KEY is missing");
    expect(loadModelConfig({ ...env, GOOGLE_GENERATIVE_AI_API_KEY: "g" }).PD_MODEL).toBe("google/gemini-3.8-flash");
  });

  it("rejects a provider it has no key for", () => {
    expect(() => loadModelConfig({ PD_MODEL: "openai/gpt-x", OPENAI_API_KEY: "k" })).toThrow(/anthropic\/<model> or google/);
  });
});

describe("loadGitHubConfig", () => {
  const valid = {
    GITHUB_APP_ID: "123",
    GITHUB_APP_PRIVATE_KEY_PATH: "./secrets/app.pem",
    GITHUB_INSTALLATION_ID: "456",
    PD_TARGET_REPO: "owner/pipeline-doctor-sample",
  };

  it("parses ids as numbers and needs no model settings", () => {
    const config = loadGitHubConfig(valid);
    expect(config.GITHUB_APP_ID).toBe(123);
    expect(config.GITHUB_INSTALLATION_ID).toBe(456);
  });

  it("lists every missing variable", () => {
    expect(() => loadGitHubConfig({})).toThrow(/GITHUB_APP_ID is missing[\s\S]*GITHUB_INSTALLATION_ID is missing/);
  });

  it("rejects a non-numeric app id", () => {
    expect(() => loadGitHubConfig({ ...valid, GITHUB_APP_ID: "abc" })).toThrow("GITHUB_APP_ID:");
  });
});

describe("loadDatabaseConfig", () => {
  it("accepts a postgres connection string", () => {
    const url = "postgresql://localhost:5432/app";
    expect(loadDatabaseConfig({ DATABASE_URL: url }).DATABASE_URL).toBe(url);
  });

  it("says DATABASE_URL is missing", () => {
    expect(() => loadDatabaseConfig({})).toThrow(/DATABASE_URL is missing/);
  });

  it("rejects a value that is not a postgres URL", () => {
    expect(() => loadDatabaseConfig({ DATABASE_URL: "mysql://x" })).toThrow(/postgres/);
  });
});
