import { describe, expect, it } from "vitest";
import { rootCauseFound, scoreCase, summarize, type Answer } from "../eval/score.js";
import type { RepairContract } from "../src/agent/contract.js";

const case01: Answer = {
  case: "case-01",
  classification: "code_bug",
  decision: "fix",
  root_cause: { file: "src/cart.ts", lines: [25, 31], keywords: ["off-by-one", "<=", "length"] },
};
const case08: Answer = { case: "case-08", classification: "flaky_test", decision: "dont_fix" };

const found: RepairContract = {
  classification: "code_bug",
  decision: "dont_fix",
  diagnosis: "The loop condition i <= items.length reads one element past the end.",
  evidence: [
    { kind: "log", excerpt: "TypeError: Cannot read properties of undefined" },
    { kind: "file", file: "src/cart.ts", line: 27, excerpt: "for (let i = 0; i <= items.length; i++)" },
  ],
  confidence: "high",
  suggested_action: "Change <= to <.",
};

describe("rootCauseFound", () => {
  const rc = case01.root_cause!;
  it.each<[string, Partial<RepairContract>, boolean]>([
    ["file, line in range and keyword", {}, true],
    ["line at the edge of the slack (31 + 3)", { evidence: [{ kind: "file", file: "src/cart.ts", line: 34, excerpt: "x" }] }, true],
    ["line just outside the slack (25 - 4)", { evidence: [{ kind: "file", file: "src/cart.ts", line: 21, excerpt: "x" }] }, false],
    ["log evidence naming the file counts", { evidence: [{ kind: "log", file: "src/cart.ts", line: 29, excerpt: "x" }] }, true],
    ["a ./ or b/ prefix on the path is ignored", { evidence: [{ kind: "file", file: "./src/cart.ts", line: 27, excerpt: "x" }] }, true],
    ["the wrong file", { evidence: [{ kind: "file", file: "src/pricing.ts", line: 27, excerpt: "x" }] }, false],
    ["the right file with no line", { evidence: [{ kind: "file", file: "src/cart.ts", excerpt: "x" }] }, false],
    ["no keyword anywhere", { diagnosis: "Something in the cart module is broken somehow." }, false],
    [
      "keyword only in the explanation",
      { diagnosis: "The cart module reads past the end of the array.", explanation: "Off-by-one in the loop." },
      true,
    ],
    ["keyword match ignores case", { diagnosis: "An OFF-BY-ONE error in the loop of the cart module." }, true],
  ])("%s", (_name, change, expected) => {
    expect(rootCauseFound({ ...found, ...change }, rc)).toBe(expected);
  });
});

describe("scoreCase", () => {
  it("scores a code bug with its root cause, and reports the decision", () => {
    expect(scoreCase(case01, { contract: found, status: "dont_fix", costUsd: 0.05 })).toEqual({
      case: "case-01",
      expected: "code_bug",
      got: "code_bug",
      classification_ok: true,
      root_cause_ok: true,
      decision_ok: false,
      green_ok: null,
      status: "dont_fix",
      cost_usd: 0.05,
    });
  });

  it("does not score a root cause for a case that has none", () => {
    const flaky: RepairContract = { ...found, classification: "flaky_test", evidence: [{ kind: "log", excerpt: "timed out" }] };
    expect(scoreCase(case08, { contract: flaky, status: "dont_fix", costUsd: 0 })).toMatchObject({
      classification_ok: true,
      root_cause_ok: null,
      decision_ok: true,
    });
  });

  it("scores green only for a case to fix in a repair run", () => {
    expect(scoreCase(case01, { contract: found, status: "ci_passed", costUsd: 0, green: true }).green_ok).toBe(true);
    expect(scoreCase(case01, { contract: found, status: "dont_fix", costUsd: 0, green: false }).green_ok).toBe(false);
    expect(scoreCase(case08, { contract: found, status: "dont_fix", costUsd: 0, green: false }).green_ok).toBeNull();
    expect(scoreCase(case01, { contract: found, status: "diagnosed", costUsd: 0 }).green_ok).toBeNull();
  });

  it("scores a run with no contract as zero and keeps the reason", () => {
    expect(scoreCase(case01, { contract: null, status: "failed", costUsd: 0, reason: "timed out" })).toMatchObject({
      got: null,
      classification_ok: false,
      root_cause_ok: false,
      decision_ok: null,
      reason: "timed out",
    });
  });
});

describe("summarize", () => {
  it("counts only scored cells and adds up cost", () => {
    const a = scoreCase(case01, { contract: found, status: "dont_fix", costUsd: 0.25 });
    const b = scoreCase(case08, { contract: null, status: "failed", costUsd: 0.5 });
    expect(summarize([a, b])).toEqual({
      cases: 2,
      classification: { ok: 1, of: 2 },
      root_cause: { ok: 1, of: 1 },
      decision: { ok: 0, of: 1 },
      green: { ok: 0, of: 0 },
      total_cost_usd: 0.75,
      max_cost_usd: 0.5,
    });
  });
});
