import { describe, expect, it } from "vitest";
import { RepairContract, contractViolation } from "../src/agent/contract.js";

const fix: RepairContract = {
  classification: "code_bug",
  decision: "fix",
  diagnosis: "lineTotals loops with i <= items.length and reads past the end of the array.",
  evidence: [
    { kind: "log", excerpt: "TypeError: Cannot read properties of undefined (reading 'price')" },
    { kind: "file", excerpt: "for (let i = 0; i <= items.length; i++) {", file: "src/cart.ts", line: 27 },
  ],
  confidence: "high",
  patch: "--- a/src/cart.ts\n+++ b/src/cart.ts\n@@ -27 +27 @@\n-  for (let i = 0; i <= items.length; i++) {\n+  for (let i = 0; i < items.length; i++) {\n",
  explanation: "The loop now stops at the last valid index.",
};

const dontFix: RepairContract = {
  classification: "flaky_test",
  decision: "dont_fix",
  diagnosis: "The rates test races a random 20-80 ms stub against a 50 ms timeout.",
  evidence: [{ kind: "log", excerpt: "Error: timed out after 50ms" }],
  confidence: "medium",
  suggested_action: "Stub the rate service with a fixed latency or raise the timeout.",
};

describe("contractViolation", () => {
  it.each<[string, RepairContract, string | null]>([
    ["a valid fix", fix, null],
    ["a valid dont_fix", dontFix, null],
    ["fix on a non-code bug", { ...fix, classification: "flaky_test" }, "fix requires code_bug"],
    ["fix with low confidence", { ...fix, confidence: "low" }, "low confidence must be dont_fix"],
    ["fix without a patch", { ...fix, patch: undefined }, "fix requires patch and explanation"],
    ["fix without an explanation", { ...fix, explanation: undefined }, "fix requires patch and explanation"],
    [
      "fix with only log evidence",
      { ...fix, evidence: [{ kind: "log", excerpt: "TypeError" }] },
      "fix requires file evidence from a source file",
    ],
    [
      "fix with file evidence but no file path",
      { ...fix, evidence: [{ kind: "file", excerpt: "for (...)" }] },
      "fix requires file evidence from a source file",
    ],
    ["dont_fix with a patch", { ...dontFix, patch: "--- a/x\n+++ b/x\n" }, "dont_fix must not include a patch"],
    ["dont_fix without an action", { ...dontFix, suggested_action: undefined }, "dont_fix requires suggested_action"],
    ["dont_fix with low confidence", { ...dontFix, confidence: "low" }, null],
  ])("%s", (_name, contract, expected) => {
    expect(contractViolation(contract)).toBe(expected);
  });
});

describe("contractViolation in diagnose-only", () => {
  const diagnosed: RepairContract = { ...fix, patch: undefined };
  const rules = { allowPatch: false };

  it.each<[string, RepairContract, string | null]>([
    ["a fix diagnosis without a patch", diagnosed, null],
    ["a fix with a patch", fix, "patch in diagnose-only phase"],
    ["a dont_fix with a patch", { ...dontFix, patch: "--- a/x\n+++ b/x\n" }, "patch in diagnose-only phase"],
    ["a valid dont_fix", dontFix, null],
    ["a fix without an explanation", { ...diagnosed, explanation: undefined }, "fix requires patch and explanation"],
    ["a fix with low confidence", { ...diagnosed, confidence: "low" }, "low confidence must be dont_fix"],
    ["a fix with only log evidence", { ...diagnosed, evidence: [{ kind: "log", excerpt: "TypeError" }] }, "fix requires file evidence from a source file"],
  ])("%s", (_name, contract, expected) => {
    expect(contractViolation(contract, rules)).toBe(expected);
  });
});

describe("RepairContract schema", () => {
  it("accepts both valid examples", () => {
    expect(RepairContract.safeParse(fix).success).toBe(true);
    expect(RepairContract.safeParse(dontFix).success).toBe(true);
  });

  it.each<[string, unknown]>([
    ["an unknown classification", { ...dontFix, classification: "cosmic_rays" }],
    ["empty evidence", { ...dontFix, evidence: [] }],
    ["a diagnosis under 20 characters", { ...dontFix, diagnosis: "too short" }],
    ["more than 10 evidence items", { ...dontFix, evidence: Array(11).fill(dontFix.evidence[0]) }],
    ["a non-integer line", { ...fix, evidence: [{ kind: "file", excerpt: "x", file: "src/a.ts", line: 1.5 }] }],
  ])("rejects %s", (_name, value) => {
    expect(RepairContract.safeParse(value).success).toBe(false);
  });
});
