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
const repairPhase = { PD_PHASE: "repair", PD_PROMPT_VERSION: "v1" } as const;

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
function fakeGitHub(opts: { cartMode?: string; refStatus?: number } = {}) {
  const request = vi.fn(async (route: string, params: Record<string, unknown>) => {
    if (route === "GET /repos/{owner}/{repo}/git/trees/{tree_sha}") {
      return {
        data: {
          truncated: false,
          tree: [
            { path: "src", type: "tree", mode: "040000" },
            { path: "src/cart.ts", type: "blob", mode: opts.cartMode ?? "100644" },
            { path: "test/cart.test.ts", type: "blob", mode: "100644" },
          ],
        },
      };
    }
    if (route === "GET /repos/{owner}/{repo}/git/commits/{commit_sha}") return { data: { tree: { sha: "basetree" } } };
    if (route === "POST /repos/{owner}/{repo}/git/trees") return { data: { sha: "newtree" } };
    if (route === "POST /repos/{owner}/{repo}/git/commits") return { data: { sha: "c0ffee1" } };
    if (route === "POST /repos/{owner}/{repo}/git/refs") {
      if (opts.refStatus) throw Object.assign(new Error("Reference already exists"), { status: opts.refStatus });
      return { data: {} };
    }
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

async function investigate(
  steps: Step[],
  cap = 1,
  timeouts?: { totalMs: number; stepMs: number },
  opts: { phase?: typeof phase | typeof repairPhase; github?: Parameters<typeof fakeGitHub>[0] } = {},
) {
  const { octokit, request } = fakeGitHub(opts.github);
  const model = fakeModel(steps);
  const progress: string[] = [];
  const doctor = createDoctor(
    { ...config, PD_MAX_COST_USD: cap },
    { languageModel: model, onProgress: (line) => progress.push(line), timeouts },
  );
  const inv = await repo.createInvestigation({ repo: "o/r", runId: 99, attempt: 1, headSha: "d365ba5", source: "manual" });
  const run = await createInvestigateWorkflow({ repo, octokit, doctor, config: opts.phase ?? phase }).createRun();
  const result = await run.start({ inputData: { investigationId: inv.id, owner: "o", repo: "r", runId: 99, attempt: 1 } });
  if (result.status !== "success") throw new Error(`workflow ${result.status}`);
  const attempt = await pglite.query<{ repair_sha: string | null; patch_rejected_reason: string | null; error: string | null }>(
    "SELECT repair_sha, patch_rejected_reason, error FROM attempts WHERE investigation_id = $1 AND n = 1",
    [inv.id],
  );
  return { out: result.result, saved: await repo.getInvestigation(inv.id), attempt: attempt.rows[0], request, model, progress };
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

describe("investigate workflow (repair)", () => {
  const PATCH = "--- a/src/cart.ts\n+++ b/src/cart.ts\n@@ -1 +1 @@\n-export function total() {}\n+export function total() { return 0; }\n";
  const repair = (patch: string, github?: Parameters<typeof fakeGitHub>[0]) =>
    investigate([{ contract: { ...diagnosis, patch } }], 1, undefined, { phase: repairPhase, github });
  const writes = (request: ReturnType<typeof fakeGitHub>["request"]) =>
    request.mock.calls.map((c) => c[0]).filter((r) => !r.startsWith("GET "));

  it("pushes a valid fix to its repair branch and waits for CI", async () => {
    const { out, saved, attempt, request } = await repair(PATCH);
    expect(out).toMatchObject({ status: "awaiting_ci" });
    expect(saved).toMatchObject({ status: "awaiting_ci", repair_branch: "pipeline-doctor/99-1", fix_attempts: 1 });
    expect(attempt).toMatchObject({ repair_sha: "c0ffee1", patch_rejected_reason: null });
    expect(writes(request)).toEqual([
      "POST /repos/{owner}/{repo}/git/trees",
      "POST /repos/{owner}/{repo}/git/commits",
      "POST /repos/{owner}/{repo}/git/refs",
    ]);
    expect(request).toHaveBeenCalledWith("POST /repos/{owner}/{repo}/git/trees", {
      owner: "o",
      repo: "r",
      base_tree: "basetree",
      tree: [{ path: "src/cart.ts", mode: "100644", type: "blob", content: "export function total() { return 0; }\n" }],
    });
    expect(request).toHaveBeenCalledWith("POST /repos/{owner}/{repo}/git/commits", {
      owner: "o",
      repo: "r",
      message: "Pipeline Doctor repair: run 99, attempt 1",
      tree: "newtree",
      parents: ["d365ba5"],
    });
  });

  it("refuses a patch the policy blocks and writes nothing", async () => {
    const patch = PATCH.replaceAll("src/cart.ts", "test/cart.test.ts");
    const { out, saved, attempt, request } = await repair(patch);
    expect(out).toMatchObject({ status: "failed", reason: "existing tests are read-only: test/cart.test.ts" });
    expect(saved).toMatchObject({ status: "failed", repair_branch: null });
    expect(attempt?.patch_rejected_reason).toBe("existing tests are read-only: test/cart.test.ts");
    expect(writes(request)).toEqual([]);
  });

  it("refuses a patch that does not apply and writes nothing", async () => {
    const { out, attempt, request } = await repair(PATCH.replace("-export function total() {}", "-export function sum() {}"));
    expect(out).toMatchObject({ status: "failed", reason: "patch does not apply: src/cart.ts" });
    expect(attempt?.patch_rejected_reason).toBe("patch does not apply: src/cart.ts");
    expect(writes(request)).toEqual([]);
  });

  it("refuses to write over a symlink", async () => {
    const { out, request } = await repair(PATCH, { cartMode: "120000" });
    expect(out).toMatchObject({ status: "failed", reason: "not a regular file (mode 120000): src/cart.ts" });
    expect(writes(request)).toEqual([]);
  });

  it("fails the attempt when the branch already exists, without overwriting it", async () => {
    const { out, saved, request } = await repair(PATCH, { refStatus: 422 });
    expect(out).toMatchObject({ status: "failed", reason: "push failed: repair branch already exists: pipeline-doctor/99-1" });
    expect(saved).toMatchObject({ status: "failed", repair_branch: null });
    expect(request.mock.calls.map((c) => c[0])).not.toContain("PATCH /repos/{owner}/{repo}/git/refs/{ref}");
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
