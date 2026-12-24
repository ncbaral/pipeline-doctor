import { PGlite } from "@electric-sql/pglite";
import { MastraLanguageModelV2Mock, simulateReadableStream } from "@mastra/core/test-utils/llm-mock";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RepairContract } from "../src/agent/contract.js";
import { createDoctor, effortOptions, structuredOutputFor } from "../src/agent/doctor.js";
import { migrate } from "../src/db/migrate.js";
import { createRepo, type Repo } from "../src/db/repo.js";
import type { GitHubClient } from "../src/github/app.js";
import { createInvestigateWorkflow } from "../src/workflow/investigate.js";

const OPUS = "anthropic/claude-opus-5-5";
const config = { PD_MODEL: OPUS, PD_EFFORT: "medium", PD_MAX_COST_USD: 1 } as const;
const phase = { PD_PHASE: "diagnose-only", PD_PROMPT_VERSION: "v1" } as const;

const diagnosis: RepairContract = {
  classification: "code_bug",
  decision: "fix",
  diagnosis: "The loop in total() runs one step past the end of items, so items[i] is undefined.",
  evidence: [
    { kind: "log", excerpt: "TypeError: Cannot read properties of undefined (reading 'price')" },
    { kind: "file", file: "src/cart.ts", line: 27, excerpt: "for (let i = 0; i <= items.length; i++)" },
  ],
  confidence: "high",
  explanation: "Change <= to < in the loop bound.",
};

/** A fake GitHub: one failed run, and the repo files the agent may read. */
function fakeGitHub() {
  const request = vi.fn(async (route: string, params: Record<string, unknown>) => {
    if (route === "GET /repos/{owner}/{repo}/actions/runs/{run_id}") {
      return { data: { run_attempt: 1, head_sha: "d365ba5", head_branch: "case-01", name: "CI" } };
    }
    if (route.endsWith("/attempts/{attempt_number}/jobs")) {
      return {
        data: { jobs: [{ id: 7, name: "test", conclusion: "failure", steps: [{ name: "Run npm test", conclusion: "failure" }] }] },
      };
    }
    if (route.endsWith("/jobs/{job_id}/logs")) {
      return { data: "##[group]Run npm test\nTypeError: Cannot read properties of undefined\n##[error]Process completed with exit code 1.\n" };
    }
    if (route.includes("/contents/")) {
      return { data: params.path === "src/cart.ts" ? "export function total() {}\n" : "" };
    }
    throw new Error(`unexpected route ${route}`);
  });
  return { octokit: { request } as unknown as GitHubClient, request };
}

type Step = { toolCall?: { name: string; input: unknown }; contract?: unknown; text?: string; inputTokens?: number; delayMs?: number };

/** A scripted model: each call plays the next step. Streaming calls (the structuring pass) get text. */
function fakeModel(steps: Step[]) {
  let i = 0;
  return new MastraLanguageModelV2Mock({
    doStream: async () => {
      const step = steps[Math.min(i++, steps.length - 1)]!;
      const text = step.text ?? JSON.stringify(step.contract);
      const usage = { inputTokens: 1_000, outputTokens: 100, totalTokens: 0 };
      return {
        stream: simulateReadableStream({
          chunks: [
            { type: "stream-start", warnings: [] },
            { type: "text-start", id: "1" },
            { type: "text-delta", id: "1", delta: text },
            { type: "text-end", id: "1" },
            { type: "finish", finishReason: "stop", usage },
          ],
        }),
      };
    },
    doGenerate: async () => {
      const step = steps[Math.min(i++, steps.length - 1)]!;
      if (step.delayMs) await new Promise((resolve) => setTimeout(resolve, step.delayMs));
      const usage = { inputTokens: step.inputTokens ?? 10_000, outputTokens: 500, totalTokens: 0 };
      if (step.toolCall) {
        return {
          content: [{ type: "tool-call", toolCallId: `t${i}`, toolName: step.toolCall.name, input: JSON.stringify(step.toolCall.input) }],
          finishReason: "tool-calls",
          usage,
          warnings: [],
        };
      }
      return {
        content: [{ type: "text", text: step.text ?? JSON.stringify(step.contract) }],
        finishReason: "stop",
        usage,
        warnings: [],
      };
    },
  });
}

let pglite: PGlite;
let repo: Repo;

beforeEach(async () => {
  pglite = new PGlite();
  await migrate(pglite);
  repo = createRepo(pglite);
});

afterEach(async () => {
  await pglite.close();
});

async function investigate(steps: Step[], cap = 1, timeouts?: { totalMs: number; stepMs: number }) {
  const { octokit, request } = fakeGitHub();
  const model = fakeModel(steps);
  const progress: string[] = [];
  const doctor = createDoctor(
    { ...config, PD_MAX_COST_USD: cap },
    { languageModel: model, onProgress: (line) => progress.push(line), timeouts },
  );
  const inv = await repo.createInvestigation({ repo: "o/r", runId: 99, attempt: 1, headSha: "d365ba5", source: "manual" });
  const run = await createInvestigateWorkflow({ repo, octokit, doctor, config: phase }).createRun();
  const result = await run.start({ inputData: { investigationId: inv.id, owner: "o", repo: "r", runId: 99, attempt: 1 } });
  if (result.status !== "success") throw new Error(`workflow ${result.status}`);
  return { out: result.result, saved: await repo.getInvestigation(inv.id), request, model, progress };
}

describe("investigate workflow (diagnose-only)", () => {
  it("reads a file at the failing commit, then saves a valid diagnosis with its cost", async () => {
    const { out, saved, request, model, progress } = await investigate([
      { toolCall: { name: "readFile", input: { path: "src/cart.ts" } } },
      { contract: diagnosis },
    ]);

    expect(progress).toEqual([
      `step 1: waiting for ${OPUS}...`,
      "step 1: readFile src/cart.ts · USD 0.0500 so far",
      "step 2: answer (stop) · USD 0.1000 so far",
    ]);

    expect(out.status).toBe("diagnosed");
    // 2 steps × (10k input at $4/M + 500 output at $20/M) = 0.10
    expect(out.costUsd).toBeCloseTo(0.1, 6);
    expect(saved).toMatchObject({ status: "diagnosed", classification: "code_bug", decision: "fix", confidence: "high", cost_usd: "0.1000", model: OPUS, prompt_version: "v1", fix_attempts: 1 });
    expect(request).toHaveBeenCalledWith(expect.stringContaining("/contents/"), expect.objectContaining({ path: "src/cart.ts", ref: "d365ba5" }));

    const prompt = JSON.stringify(model.doGenerateCalls[0]?.prompt);
    expect(prompt).toContain("Diagnosis only: do not include a patch.");
    expect(prompt).toContain("<untrusted_log>");
  });

  it("rejects a patch in the diagnose-only phase", async () => {
    const { out, saved } = await investigate([{ contract: { ...diagnosis, patch: "--- a/src/cart.ts\n+++ b/src/cart.ts\n" } }]);
    expect(out).toMatchObject({ status: "failed", reason: "patch in diagnose-only phase" });
    expect(saved?.status).toBe("failed");
  });

  it("finishes as dont_fix", async () => {
    const { out } = await investigate([
      {
        contract: {
          classification: "flaky_test",
          decision: "dont_fix",
          diagnosis: "The test races a random 20-80 ms delay against a 50 ms timeout.",
          evidence: [{ kind: "log", excerpt: "Test timed out in 50ms" }],
          confidence: "medium",
          suggested_action: "Re-run the job, then make the test deterministic.",
        },
      },
    ]);
    expect(out.status).toBe("dont_fix");
  });

  it("records a contract that breaks a rule as a failed attempt", async () => {
    const { out } = await investigate([{ contract: { ...diagnosis, confidence: "low" } }]);
    expect(out.status).toBe("failed");
    expect(out.reason).toMatch(/low/i);
  });

  it("records output that is not a valid contract as a failed attempt", async () => {
    const { out, saved } = await investigate([{ text: "I could not decide." }]);
    expect(out.status).toBe("failed");
    expect(out.reason).toBeTruthy();
    expect(saved?.fix_attempts).toBe(1);
  });

  it("stops at the cost cap and records cost_capped with what was spent", async () => {
    // Each step costs 0.25M × $4/M + 500 × $20/M = $1.01, over a $1 cap.
    const { out, saved } = await investigate(
      [
        { toolCall: { name: "readFile", input: { path: "src/cart.ts" } }, inputTokens: 250_000 },
        { contract: diagnosis },
      ],
      1,
    );
    expect(out.status).toBe("cost_capped");
    expect(out.reason).toContain("Cost cap of USD 1.00 reached");
    expect(saved?.status).toBe("cost_capped");
    expect(Number(saved?.cost_usd)).toBeCloseTo(1.01, 4);
  });
});

describe("run limit", () => {
  it("ends a hung model call as a failed attempt with the reason", async () => {
    const { out, saved } = await investigate([{ contract: diagnosis, delayMs: 2_000 }], 1, { totalMs: 200, stepMs: 150 });
    expect(out.status).toBe("failed");
    expect(out.reason).toMatch(/time/i);
    expect(saved?.status).toBe("failed");
  });
});

describe("OpenRouter two-pass answer", () => {
  const NEMOTRON = "openrouter/nvidia/nemotron-3.5-super-vl:free";

  it("uses a separate structuring pass only for OpenRouter models", () => {
    expect(structuredOutputFor(OPUS)).not.toHaveProperty("model");
    expect(structuredOutputFor("google/gemini-3.8-flash")).not.toHaveProperty("model");
    expect(structuredOutputFor(NEMOTRON)).toHaveProperty("model", NEMOTRON);
  });

  it("lets the agent use tools in plain text, then writes the contract", async () => {
    const { octokit, request } = fakeGitHub();
    const model = fakeModel([
      { toolCall: { name: "readFile", input: { path: "src/cart.ts" } } },
      { text: "The loop bound in src/cart.ts line 27 is off by one." },
      { contract: diagnosis },
    ]);
    const doctor = createDoctor({ ...config, PD_MODEL: NEMOTRON }, { languageModel: model });
    const inv = await repo.createInvestigation({ repo: "o/r", runId: 99, attempt: 1, headSha: "d365ba5", source: "manual" });
    const run = await createInvestigateWorkflow({ repo, octokit, doctor, config: phase }).createRun();
    const result = await run.start({ inputData: { investigationId: inv.id, owner: "o", repo: "r", runId: 99, attempt: 1 } });

    expect(result.status).toBe("success");
    if (result.status !== "success") return;
    expect(result.result).toMatchObject({ status: "diagnosed", costUsd: 0 });
    expect(request).toHaveBeenCalledWith(expect.stringContaining("/contents/"), expect.objectContaining({ path: "src/cart.ts" }));
    // The agent's own steps are plain text; only the structuring pass asks for JSON.
    expect(model.doGenerateCalls[0]?.responseFormat?.type ?? "text").toBe("text");
    const structuring = model.doStreamCalls.at(-1) ?? model.doGenerateCalls.at(-1);
    expect(structuring?.responseFormat?.type).toBe("json");
  });
});

describe("effortOptions", () => {
  it("sends nothing to OpenRouter models", () => {
    expect(effortOptions("openrouter/nvidia/nemotron-3.5-super-vl:free", "high")).toEqual({});
  });

  it("sends effort to Anthropic and a thinking level to Gemini", () => {
    expect(effortOptions(OPUS, "high")).toEqual({ anthropic: { effort: "high" } });
    expect(effortOptions("google/gemini-3.8-flash", "medium")).toEqual({ google: { thinkingConfig: { thinkingLevel: "medium" } } });
    expect(effortOptions("google/gemini-3.8-flash", "max")).toEqual({ google: { thinkingConfig: { thinkingLevel: "xhigh" } } });
  });
});
