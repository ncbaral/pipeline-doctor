import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { redact } from "../src/logs/redact.js";
import { MAX_CHARS, trimLog } from "../src/logs/trim.js";

const fixture = (name: string) => readFileSync(new URL(`./fixtures/logs/${name}`, import.meta.url), "utf8");

describe("trimLog on real case logs", () => {
  it("case-01: keeps the failing test output and drops setup and cleanup", () => {
    const out = trimLog(fixture("case-01.log"), ["Run npm test"]);
    expect(out).toContain("##[group]Run npm test");
    expect(out).toContain("Cannot read properties of undefined (reading 'price')");
    expect(out).not.toContain("Run actions/checkout");
    expect(out).not.toContain("Post job cleanup");
    expect(out).not.toMatch(/^\d{4}-\d{2}-\d{2}T/m);
  });

  it("case-05: keeps the lint error", () => {
    const out = trimLog(fixture("case-05.log"), ["Run npm run lint"]);
    expect(out).toContain("##[group]Run npm run lint");
    expect(out).toContain("'before' is assigned a value but never used");
    expect(out).not.toContain("Run npm ci");
  });

  it("case-09: finds a named step through its error line", () => {
    const out = trimLog(fixture("case-09.log"), ["Smoke test external API"]);
    expect(out).toContain("DEMO_API_TOKEN is not set");
    expect(out).not.toContain("Run npm test");
  });
});

describe("trimLog limits", () => {
  it("falls back to the tail when no section matches", () => {
    const raw = Array.from({ length: 1000 }, (_, i) => `line ${i}`).join("\n");
    const out = trimLog(raw, ["Run nothing"]);
    expect(out.split("\n")).toHaveLength(300);
    expect(out.endsWith("line 999")).toBe(true);
  });

  it("caps the size and keeps the end", () => {
    const raw = `##[group]Run npm test\n${"x".repeat(100_000)}\n##[error]the end`;
    const out = trimLog(raw, ["Run npm test"]);
    expect(out.length).toBeLessThanOrEqual(MAX_CHARS);
    expect(out.endsWith("##[error]the end")).toBe(true);
  });
});

describe("redact", () => {
  const out = redact(trimLog(fixture("fake-secrets.log"), ["Run npm test"]));

  it.each([
    "ghp_aaaa",
    "github_pat_11",
    "sk-ant-api03",
    "AKIAIOSFODNN7EXAMPLE",
    "MIIEowIBAAKCAQEA",
    "fake.jwt.value",
    "hunter2-fake",
    "fake-api-key-123",
    "fake-client-secret",
  ])("removes %s", (secret) => {
    expect(out).not.toContain(secret);
  });

  it("leaves ordinary log text and GitHub's own masks alone", () => {
    expect(redact("token: ***")).toBe("token: ***");
    expect(redact("DEMO_API_TOKEN: \n##[endgroup]")).toBe("DEMO_API_TOKEN: \n##[endgroup]");
    expect(redact("Tests  19 passed (19)")).toBe("Tests  19 passed (19)");
    expect(out).toContain("##[error]Process completed with exit code 1.");
  });
});
