import { PGlite } from "@electric-sql/pglite";
import { MastraLanguageModelV2Mock, simulateReadableStream } from "@mastra/core/test-utils/llm-mock";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RepairContract } from "../src/agent/contract.js";
import { createDoctor, effortOptions, structuredOutputFor } from "../src/agent/doctor.js";
import { migrate } from "../src/db/migrate.js";
import { createRepo, type Repo } from "../src/db/repo.js";
import type { GitHubClient } from "../src/github/app.js";
import { pollAwaitingCi } from "../src/jobs/poll-ci.js";
import { createInvestigateWorkflow } from "../src/workflow/investigate.js";
import { parseRepoKey } from "../src/workflow/run.js";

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
type CiRun = { id: number; status: string; conclusion?: string | null };

function fakeGitHub(opts: { cartMode?: string; refStatus?: number; files?: Record<string, string>; ciRuns?: CiRun[][] } = {}) {
  const request = vi.fn(async (route: string, params: Record<string, unknown>) => {
    if (route === "GET /repos/{owner}/{repo}/actions/runs") return { data: { workflow_runs: opts.ciRuns?.shift() ?? [] } };
    if (route === "GET /repos/{owner}/{repo}/compare/{basehead}") {
      return { data: { files: [{ filename: "src/cart.ts", patch: "@@ -1 +1 @@\n-export function total() {}\n+export function total() { return 0; }" }] } };
    }
    if (route === "POST /repos/{owner}/{repo}/pulls") return { data: { html_url: "https://github.com/o/r/pull/7", number: 7 } };
    if (route === "GET /repos/{owner}/{repo}/git/trees/{tree_sha}") {
      return {
        data: {
          truncated: false,
          tree: [
            { path: "src", type: "tree", mode: "040000" },
            { path: "src/cart.ts", type: "blob", mode: opts.cartMode ?? "100644" },
            { path: "test/cart.test.ts", type: "blob", mode: "100644" },
            { path: ".env", type: "blob", mode: "100644" },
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
      const id = params.run_id === 99 ? 7 : 8;
      return {
        data: { jobs: [{ id, name: "test", conclusion: "failure", steps: [{ name: "Run npm test", conclusion: "failure" }] }] },
      };
    }
    if (route.endsWith("/jobs/{job_id}/logs")) {
      if (params.job_id === 8) {
        return { data: "##[group]Run npm test\nAssertionError: expected 0 to be 3 // repair-ci-log\n##[error]Process completed with exit code 1.\n" };
      }
      return { data: "##[group]Run npm test\nTypeError: Cannot read properties of undefined\n##[error]Process completed with exit code 1.\n" };
    }
    if (route.includes("/contents/")) {
      const extra = opts.files?.[params.path as string];
      if (extra !== undefined) return { data: extra };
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
    expect(prompt).toContain("Diagnosis only: do not include edits.");
    expect(prompt).toContain("<untrusted_log>");
  });

  it("rejects edits in the diagnose-only phase", async () => {
    const edits = [{ file: "src/cart.ts", find: "total()", replace: "sum()" }];
    const { out, saved } = await investigate([{ contract: { ...diagnosis, edits } }]);
    expect(out).toMatchObject({ status: "failed", reason: "edits in diagnose-only phase" });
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
  type Edits = { file: string; find: string; replace: string }[];
  const FIX: Edits = [{ file: "src/cart.ts", find: "export function total() {}", replace: "export function total() { return 0; }" }];
  const repair = (edits: Edits, github?: Parameters<typeof fakeGitHub>[0]) =>
    investigate([{ contract: { ...diagnosis, edits } }], 1, undefined, { phase: repairPhase, github });
  const writes = (request: ReturnType<typeof fakeGitHub>["request"]) =>
    request.mock.calls.map((c) => c[0]).filter((r) => !r.startsWith("GET "));

  it("tells the agent to give edits without line-number prefixes", async () => {
    const { model } = await repair(FIX);
    const prompt = JSON.stringify(model.doGenerateCalls[0]?.prompt);
    expect(prompt).toContain("Give a fix as edits");
    expect(prompt).toContain("without the \\\"27: \\\" line-number");
    expect(prompt).not.toContain("Diagnosis only: do not include edits.");
  });

  it("pushes a valid fix to its repair branch and waits for CI", async () => {
    const { out, saved, attempt, request } = await repair(FIX);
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

  it("pushes a fix whose line breaks were written out as \\n", async () => {
    const edits: Edits = [{ file: "src/cart.ts", find: "export function total() {}\\n", replace: "export function total() {\\n  return 0;\\n}\\n" }];
    const { out, request } = await repair(edits);
    expect(out).toMatchObject({ status: "awaiting_ci" });
    expect(request).toHaveBeenCalledWith(
      "POST /repos/{owner}/{repo}/git/trees",
      expect.objectContaining({ tree: [expect.objectContaining({ content: "export function total() {\n  return 0;\n}\n" })] }),
    );
  });

  it("refuses an edit the policy blocks and writes nothing", async () => {
    const edits: Edits = [{ file: "test/cart.test.ts", find: "", replace: "x" }];
    const { out, saved, attempt, request } = await repair(edits, { files: { "test/cart.test.ts": "it('x');\n" } });
    expect(out).toMatchObject({ status: "failed", reason: "empty find for existing file: test/cart.test.ts" });
    expect(saved).toMatchObject({ status: "failed", repair_branch: null });
    expect(attempt?.patch_rejected_reason).toBe("empty find for existing file: test/cart.test.ts");
    expect(writes(request)).toEqual([]);
  });

  it("refuses an edit to an existing test and writes nothing", async () => {
    const edits: Edits = [{ file: "test/cart.test.ts", find: "it('x');", replace: "it.skip('x');" }];
    const { out, request } = await repair(edits, { files: { "test/cart.test.ts": "it('x');\n" } });
    expect(out).toMatchObject({ status: "failed", reason: "existing tests are read-only: test/cart.test.ts" });
    expect(writes(request)).toEqual([]);
  });

  it("refuses an edit whose find text is not in the file and writes nothing", async () => {
    const { out, attempt, request } = await repair([{ ...FIX[0]!, find: "export function sum() {}" }]);
    expect(out).toMatchObject({ status: "failed", reason: "find text not found in src/cart.ts" });
    expect(attempt?.patch_rejected_reason).toBe("find text not found in src/cart.ts");
    expect(writes(request)).toEqual([]);
  });

  it("refuses a secret file before reading it", async () => {
    const { out, request } = await repair([{ file: ".env", find: "A=1", replace: "A=2" }]);
    expect(out).toMatchObject({ status: "failed" });
    expect(out.reason).toContain(".env");
    expect(request).not.toHaveBeenCalledWith(expect.stringContaining("/contents/"), expect.objectContaining({ path: ".env" }));
    expect(writes(request)).toEqual([]);
  });

  it("refuses to write over a symlink", async () => {
    const { out, request } = await repair(FIX, { cartMode: "120000" });
    expect(out).toMatchObject({ status: "failed", reason: "not a regular file (mode 120000): src/cart.ts" });
    expect(writes(request)).toEqual([]);
  });

  it("fails the attempt when the branch already exists, without overwriting it", async () => {
    const { out, saved, request } = await repair(FIX, { refStatus: 422 });
    expect(out).toMatchObject({ status: "failed", reason: "push failed: repair branch already exists: pipeline-doctor/99-1" });
    expect(saved).toMatchObject({ status: "failed", repair_branch: null });
    expect(request.mock.calls.map((c) => c[0])).not.toContain("PATCH /repos/{owner}/{repo}/git/refs/{ref}");
  });
});

describe("CI poller", () => {
  type Edits = { file: string; find: string; replace: string }[];
  const FIRST: Edits = [
    { file: "src/cart.ts", find: "export function total() {}", replace: "export function total() { return 0; }" },
  ];
  const SECOND: Edits = [
    { file: "src/cart.ts", find: "export function total() {}", replace: "export function total() { return 3; }" },
  ];

  /** Runs attempt 1 to awaiting_ci, then returns a poll function on the same fakes. */
  async function pushed(
    ciRuns: CiRun[][],
    steps: Step[] = [{ contract: { ...diagnosis, edits: FIRST } }, { contract: { ...diagnosis, edits: SECOND } }],
    repoKey = "o/r",
  ) {
    const github = fakeGitHub({ ciRuns });
    const model = fakeModel(steps);
    const doctor = createDoctor(config, { languageModel: model });
    const deps = { repo, octokit: github.octokit, doctor, config: repairPhase };
    const inv = await repo.createInvestigation({
      repo: repoKey,
      runId: 99,
      attempt: 1,
      headSha: "d365ba5",
      source: "manual",
    });
    const first = await (
      await createInvestigateWorkflow(deps).createRun()
    ).start({
      inputData: { investigationId: inv.id, owner: "o", repo: "r", runId: 99, attempt: 1 },
    });
    expect(first.status === "success" && first.result.status).toBe("awaiting_ci");
    const attempts = async () =>
      (
        await pglite.query<{
          n: number;
          repair_sha: string | null;
          ci_run_id: string | null;
          ci_conclusion: string | null;
        }>(
          "SELECT n, repair_sha, ci_run_id::text AS ci_run_id, ci_conclusion FROM attempts WHERE investigation_id = $1 ORDER BY n",
          [inv.id],
        )
      ).rows;
    return {
      id: inv.id,
      request: github.request,
      model,
      attempts,
      poll: (now?: Date, only?: Parameters<typeof pollAwaitingCi>[0]["only"]) =>
        pollAwaitingCi({ ...deps, now: now ? () => now : undefined, only }),
    };
  }
  const refsCreated = (request: ReturnType<typeof fakeGitHub>["request"]) =>
    request.mock.calls.filter((c) => c[0] === "POST /repos/{owner}/{repo}/git/refs").map((c) => c[1].ref);

  it("opens a PR into the run's branch when CI passes", async () => {
    const t = await pushed([[{ id: 500, status: "completed", conclusion: "success" }]]);
    expect(await t.poll()).toEqual([
      {
        id: t.id,
        branch: "pipeline-doctor/99-1",
        result: "pr_opened",
        detail: "CI run 500 passed; opened https://github.com/o/r/pull/7",
      },
    ]);
    expect(await t.attempts()).toEqual([{ n: 1, repair_sha: "c0ffee1", ci_run_id: "500", ci_conclusion: "success" }]);
    expect(await repo.getInvestigation(t.id)).toMatchObject({ status: "pr_opened", pr_url: "https://github.com/o/r/pull/7" });
    expect(t.request).toHaveBeenCalledWith("GET /repos/{owner}/{repo}/actions/runs", {
      owner: "o",
      repo: "r",
      branch: "pipeline-doctor/99-1",
      head_sha: "c0ffee1",
      event: "push",
      per_page: 10,
    });
    expect(t.request).toHaveBeenCalledWith("GET /repos/{owner}/{repo}/compare/{basehead}", {
      owner: "o",
      repo: "r",
      basehead: "d365ba5...c0ffee1",
    });
    const prCall = t.request.mock.calls.find((c) => c[0] === "POST /repos/{owner}/{repo}/pulls");
    expect(prCall?.[1]).toMatchObject({
      head: "pipeline-doctor/99-1",
      base: "case-01",
      title: "Pipeline Doctor repair: run 99, attempt 1",
    });
    expect(prCall?.[1].body).toContain("https://github.com/o/r/actions/runs/500 (passed)");
    expect(prCall?.[1].body).toContain("+export function total() { return 0; }");

    // Done: nothing is left awaiting CI.
    expect(await t.poll()).toEqual([]);
  });

  it("never opens a PR for an eval repair, and counts it as passed", async () => {
    const key = "eval:0b6f3c1e-2a4d-4e8f-9c7b-1d2e3f4a5b6c:o/r";
    const t = await pushed([[{ id: 500, status: "completed", conclusion: "success" }]], undefined, key);
    const passed = { id: t.id, branch: "pipeline-doctor/99-1", result: "passed", detail: "CI run 500 passed; eval runs open no PR" };
    expect(await t.poll()).toEqual([passed]);
    expect(await repo.getInvestigation(t.id)).toMatchObject({ status: "awaiting_ci", pr_url: null });

    // The recorded pass is read back without asking GitHub again.
    const calls = t.request.mock.calls.length;
    expect(await t.poll()).toEqual([passed]);
    expect(t.request.mock.calls.length).toBe(calls);
    const routes = t.request.mock.calls.map((c) => c[0]);
    expect(routes).not.toContain("POST /repos/{owner}/{repo}/pulls");
    expect(routes).not.toContain("GET /repos/{owner}/{repo}/compare/{basehead}");
  });

  it("polls only the investigations the filter keeps", async () => {
    const t = await pushed([[{ id: 500, status: "completed", conclusion: "success" }]]);
    expect(await t.poll(undefined, () => false)).toEqual([]);
    expect(t.request.mock.calls.map((c) => c[0])).not.toContain("GET /repos/{owner}/{repo}/actions/runs");
  });

  it("opens the PR for a pass recorded before PRs existed", async () => {
    const t = await pushed([]);
    const n = (await repo.getInvestigation(t.id))!.fix_attempts;
    await repo.recordCi(t.id, n, { runId: 500, conclusion: "success" });
    expect((await t.poll())[0]).toMatchObject({ result: "pr_opened" });
    expect(t.request.mock.calls.map((c) => c[0])).not.toContain("GET /repos/{owner}/{repo}/actions/runs");
  });

  it("waits while CI is running", async () => {
    const t = await pushed([[{ id: 500, status: "in_progress" }]]);
    expect((await t.poll())[0]).toMatchObject({ result: "running", detail: "CI run 500 is in_progress" });
    expect((await repo.getInvestigation(t.id))?.status).toBe("awaiting_ci");
  });

  it("waits for a CI run to appear, then gives up after 30 minutes", async () => {
    const t = await pushed([[], []]);
    expect((await t.poll())[0]).toMatchObject({ result: "waiting" });
    const later = new Date(Date.now() + 31 * 60_000);
    expect((await t.poll(later))[0]).toMatchObject({ result: "not_validated", detail: "no CI run within 30 minutes" });
    expect((await repo.getInvestigation(t.id))?.status).toBe("fix_not_validated");
  });

  it("retries a red first attempt on a new branch, then ends red as fix_not_validated", async () => {
    const t = await pushed([
      [{ id: 500, status: "completed", conclusion: "failure" }],
      [{ id: 501, status: "completed", conclusion: "failure" }],
    ]);

    const retried = (await t.poll())[0];
    expect(retried).toMatchObject({ result: "retried", branch: "pipeline-doctor/99-2" });
    expect(retried?.detail).toBe("CI run 500 ended failure; attempt 2 is awaiting_ci");
    expect(await repo.getInvestigation(t.id)).toMatchObject({
      status: "awaiting_ci",
      fix_attempts: 2,
      repair_branch: "pipeline-doctor/99-2",
    });

    // The retry prompt shows the previous edits and the repair branch's CI log.
    const prompt = JSON.stringify(t.model.doGenerateCalls.at(-1)?.prompt);
    expect(prompt).toContain("CI still failed on it");
    expect(prompt).toContain("return 0;");
    expect(prompt).toContain("repair-ci-log");

    const ended = (await t.poll())[0];
    expect(ended).toMatchObject({ result: "not_validated", detail: "CI run 501 ended failure on attempt 2 of 2" });
    expect((await repo.getInvestigation(t.id))?.status).toBe("fix_not_validated");
    expect(await t.attempts()).toEqual([
      { n: 1, repair_sha: "c0ffee1", ci_run_id: "500", ci_conclusion: "failure" },
      { n: 2, repair_sha: "c0ffee1", ci_run_id: "501", ci_conclusion: "failure" },
    ]);

    // Each attempt got its own new branch; nothing was moved or force-pushed.
    expect(refsCreated(t.request)).toEqual(["refs/heads/pipeline-doctor/99-1", "refs/heads/pipeline-doctor/99-2"]);
    expect(t.request.mock.calls.map((c) => c[0])).not.toContain("PATCH /repos/{owner}/{repo}/git/refs/{ref}");
    expect(await t.poll()).toEqual([]);
  });

  it("ends a red retry that the agent turns into dont_fix", async () => {
    const dontFix = {
      ...diagnosis,
      decision: "dont_fix",
      confidence: "low",
      suggested_action: "Ask a human to look at the failing assertion.",
      explanation: undefined,
    };
    const t = await pushed(
      [[{ id: 500, status: "completed", conclusion: "failure" }]],
      [{ contract: { ...diagnosis, edits: FIRST } }, { contract: dontFix }],
    );
    expect((await t.poll())[0]).toMatchObject({
      result: "retried",
      detail: "CI run 500 ended failure; attempt 2 is dont_fix",
    });
    expect(refsCreated(t.request)).toEqual(["refs/heads/pipeline-doctor/99-1"]);
  });
});

describe("parseRepoKey", () => {
  it.each([
    ["o/r", { owner: "o", repo: "r", evalId: null }],
    [
      "eval:0b6f3c1e-2a4d-4e8f-9c7b-1d2e3f4a5b6c:ncbaral/pipeline-doctor-sample",
      { owner: "ncbaral", repo: "pipeline-doctor-sample", evalId: "0b6f3c1e-2a4d-4e8f-9c7b-1d2e3f4a5b6c" },
    ],
    ["eval:not-a-uuid:o/r", null],
    ["o/r/x", null],
    ["o", null],
    ["../r", null],
    ["o/.", null],
  ])("%s", (key, expected) => {
    expect(parseRepoKey(key)).toEqual(expected);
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
