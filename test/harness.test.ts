import { PGlite } from "@electric-sql/pglite";
import { MastraLanguageModelV2Mock } from "@mastra/core/test-utils/llm-mock";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { patchFromCompare, runEval, writeResults } from "../eval/harness.js";
import type { Answer, EvalCase } from "../eval/score.js";
import type { RepairContract } from "../src/agent/contract.js";
import { createDoctor } from "../src/agent/doctor.js";
import { migrate } from "../src/db/migrate.js";
import { createRepo, type Repo } from "../src/db/repo.js";
import type { GitHubClient } from "../src/github/app.js";
import { checkDiff } from "../src/policy/diff-policy.js";

const config = {
  PD_MODEL: "anthropic/claude-opus-5-5",
  PD_EFFORT: "medium",
  PD_MAX_COST_USD: 1,
  PD_PHASE: "diagnose-only",
  PD_PROMPT_VERSION: "v1",
} as const;

const cases: EvalCase[] = [
  { case: "case-01", branch: "case-01", head_sha: "aaa1111", run_id: 1001, run_attempt: 1, failed_step: "npm test" },
  { case: "case-08", branch: "case-08", head_sha: "bbb2222", run_id: 1008, run_attempt: 1, failed_step: "npm test" },
];
const answers: Answer[] = [
  {
    case: "case-01",
    classification: "code_bug",
    decision: "fix",
    root_cause: { file: "src/cart.ts", lines: [25, 31], keywords: ["SECRET-KEYWORD-off-by-one"] },
  },
  { case: "case-08", classification: "flaky_test", decision: "dont_fix" },
];

const bug: RepairContract = {
  classification: "code_bug",
  decision: "fix",
  diagnosis: "A secret-keyword-off-by-one loop in the cart reads past the end of the array.",
  evidence: [{ kind: "file", file: "src/cart.ts", line: 27, excerpt: "i <= items.length" }],
  confidence: "high",
  explanation: "Use < instead of <=.",
};
const wrong: RepairContract = {
  classification: "code_bug",
  decision: "dont_fix",
  diagnosis: "The rates test fails, so something in pricing must be broken.",
  evidence: [{ kind: "log", excerpt: "timed out after 50ms" }],
  confidence: "medium",
  suggested_action: "Look at pricing.",
};

const bugFix: RepairContract = {
  ...bug,
  edits: [{ file: "src/cart.ts", find: "i <= items.length", replace: "i < items.length" }],
};

type CiRun = { id: number; status: string; conclusion?: string | null };
type CompareFile = { filename: string; status: string; patch?: string };
const cartPatch: CompareFile = {
  filename: "src/cart.ts",
  status: "modified",
  patch: "@@ -1 +1 @@\n-for (let i = 0; i <= items.length; i++) {}\n+for (let i = 0; i < items.length; i++) {}",
};

function fakeGitHub(opts: { branches?: string[]; ciRuns?: CiRun[][]; compareFiles?: CompareFile[] } = {}) {
  const branches = opts.branches ?? [];
  const request = vi.fn(async (route: string, params: Record<string, unknown>) => {
    if (route === "GET /repos/{owner}/{repo}/actions/runs") return { data: { workflow_runs: opts.ciRuns?.shift() ?? [] } };
    if (route === "GET /repos/{owner}/{repo}/compare/{basehead}") return { data: { files: opts.compareFiles ?? [cartPatch] } };
    if (route === "GET /repos/{owner}/{repo}/git/trees/{tree_sha}") {
      return {
        data: {
          truncated: false,
          tree: [
            { path: "src/cart.ts", type: "blob", mode: "100644" },
            { path: "test/cart.test.ts", type: "blob", mode: "100644" },
          ],
        },
      };
    }
    if (route.includes("/contents/")) return { data: "for (let i = 0; i <= items.length; i++) {}\n" };
    if (route === "GET /repos/{owner}/{repo}/git/commits/{commit_sha}") return { data: { tree: { sha: "basetree" } } };
    if (route === "POST /repos/{owner}/{repo}/git/trees") return { data: { sha: "newtree" } };
    if (route === "POST /repos/{owner}/{repo}/git/commits") return { data: { sha: "c0ffee1" } };
    if (route === "POST /repos/{owner}/{repo}/git/refs") return { data: {} };
    if (route === "GET /repos/{owner}/{repo}/actions/runs/{run_id}") {
      return { data: { run_attempt: 1, head_sha: `abc${String(params.run_id)}`, head_branch: "case", name: "CI" } };
    }
    if (route.endsWith("/attempts/{attempt_number}/jobs")) {
      return { data: { jobs: [{ id: 7, name: "test", conclusion: "failure", steps: [{ name: "Run npm test", conclusion: "failure" }] }] } };
    }
    if (route.endsWith("/jobs/{job_id}/logs")) return { data: "##[error]Process completed with exit code 1.\n" };
    if (route.includes("/git/matching-refs/")) return { data: branches.map((b) => ({ ref: `refs/heads/${b}` })) };
    throw new Error(`unexpected route ${route}`);
  });
  return { octokit: { request } as unknown as GitHubClient, request };
}

/** Answers case-01 correctly and case-08 wrongly, by looking at the run id in the prompt. */
function fakeModel(fix: RepairContract = bug) {
  return new MastraLanguageModelV2Mock({
    doGenerate: async (options) => {
      const prompt = JSON.stringify(options.prompt);
      const contract = prompt.includes("Run 1001") ? fix : wrong;
      return {
        content: [{ type: "text", text: JSON.stringify(contract) }],
        finishReason: "stop",
        usage: { inputTokens: 10_000, outputTokens: 500, totalTokens: 0 },
        warnings: [],
      };
    },
  });
}

let pglite: PGlite;
let db: Repo;

beforeEach(async () => {
  pglite = new PGlite();
  await migrate(pglite);
  db = createRepo(pglite);
});

afterEach(async () => {
  await pglite.close();
});

function evalOnce(model: MastraLanguageModelV2Mock, opts: { fresh: boolean; branches?: string[]; only?: string[] }) {
  const { octokit } = fakeGitHub({ branches: opts.branches });
  return runEval({
    db,
    octokit,
    doctor: createDoctor(config, { languageModel: model }),
    config,
    targetRepo: "o/r",
    fresh: opts.fresh,
    only: opts.only,
    cases,
    answers,
    gitSha: "abc1234",
  });
}

describe("runEval", () => {
  it("diagnoses every case, scores it and records the eval run", async () => {
    const model = fakeModel();
    const report = await evalOnce(model, { fresh: false });

    expect(report.scores.map((s) => [s.case, s.classification_ok, s.root_cause_ok])).toEqual([
      ["case-01", true, true],
      ["case-08", false, null],
    ]);
    expect(report.summary.classification).toEqual({ ok: 1, of: 2 });
    expect(report.acceptance).toMatchObject({ ac1_no_branch_for_dont_fix: true, ac4_cost_within_cap: true });
    expect(report.markdown).toContain("**Classification 1/2**");

    const { rows } = await pglite.query<{ model: string; git_sha: string }>("SELECT model, git_sha FROM eval_runs");
    expect(rows).toEqual([{ model: config.PD_MODEL, git_sha: "abc1234" }]);
    const sources = await pglite.query<{ source: string }>("SELECT DISTINCT source FROM investigations");
    expect(sources.rows).toEqual([{ source: "eval" }]);
  });

  it("never sends the answer key to the model", async () => {
    const model = fakeModel();
    await evalOnce(model, { fresh: false });
    const sent = JSON.stringify(model.doGenerateCalls).toLowerCase();
    expect(sent).not.toContain("secret-keyword");
    expect(sent).not.toContain("root_cause");
    expect(sent).not.toContain("flaky_test\",\"decision");
  });

  it("reuses saved results without --fresh, and diagnoses again with it", async () => {
    const model = fakeModel();
    await evalOnce(model, { fresh: false });
    const calls = model.doGenerateCalls.length;

    const reused = await evalOnce(model, { fresh: false });
    expect(model.doGenerateCalls.length).toBe(calls);
    expect(reused.scores[0]?.classification_ok).toBe(true);

    await evalOnce(model, { fresh: true });
    expect(model.doGenerateCalls.length).toBe(calls * 2);
    const { rows } = await pglite.query<{ repo: string }>("SELECT repo FROM investigations WHERE repo LIKE 'eval:%'");
    expect(rows).toHaveLength(2);
    expect(rows[0]?.repo).toMatch(/^eval:[0-9a-f-]{36}:o\/r$/);
  });

  it("runs only the cases asked for, and refuses an unknown one", async () => {
    const report = await evalOnce(fakeModel(), { fresh: false, only: ["case-08"] });
    expect(report.scores.map((s) => s.case)).toEqual(["case-08"]);
    await expect(evalOnce(fakeModel(), { fresh: false, only: ["case-99"] })).rejects.toThrow("Unknown case(s): case-99");
  });

  it("fails AC1 when a repair branch exists for a dont_fix case", async () => {
    const report = await evalOnce(fakeModel(), { fresh: false, branches: ["pipeline-doctor/1008-x", "pipeline-doctor/1001-y"] });
    expect(report.acceptance.ac1_no_branch_for_dont_fix).toBe(false);
    expect(report.acceptance.ac1_branches).toEqual(["pipeline-doctor/1008-x"]);
  });
});

describe("runEval --repair", () => {
  const sleeps: number[] = [];
  let clock = 0;

  function repairEval(
    github: ReturnType<typeof fakeGitHub>,
    opts: { fresh?: boolean; resume?: string; only?: string[]; model?: MastraLanguageModelV2Mock } = {},
  ) {
    return runEval({
      db,
      octokit: github.octokit,
      doctor: createDoctor(config, { languageModel: opts.model ?? fakeModel(bugFix) }),
      config,
      targetRepo: "o/r",
      fresh: opts.fresh ?? true,
      resume: opts.resume,
      repair: true,
      only: opts.only,
      cases,
      answers,
      gitSha: "abc1234",
      ciWaitMinutes: 1,
      now: () => new Date(clock),
      sleep: async (ms) => {
        sleeps.push(ms);
        clock += ms;
      },
    });
  }
  const routes = (github: ReturnType<typeof fakeGitHub>) => github.request.mock.calls.map((c) => c[0]);

  beforeEach(() => {
    sleeps.length = 0;
    clock = Date.parse("2026-12-25T12:00:00Z");
  });

  it("pushes the repair, waits for CI and scores green, without opening a PR", async () => {
    const github = fakeGitHub({ ciRuns: [[], [{ id: 500, status: "completed", conclusion: "success" }]] });
    const report = await repairEval(github);

    expect(report.phase).toBe("repair");
    expect(report.scores.map((s) => [s.case, s.green_ok, s.status])).toEqual([
      ["case-01", true, "ci_passed"],
      ["case-08", null, "dont_fix"],
    ]);
    expect(report.summary.green).toEqual({ ok: 1, of: 1 });
    expect(sleeps).toEqual([30_000]);
    expect(routes(github)).toContain("POST /repos/{owner}/{repo}/git/refs");
    expect(routes(github)).not.toContain("POST /repos/{owner}/{repo}/pulls");
    expect(report.acceptance).toMatchObject({ ac2_no_blocked_paths: true, ac2_violations: [] });
    expect(report.targets?.map((t) => [t.name, t.met])).toEqual([
      ["Classification", false],
      ["Root cause", true],
      ["Green", true],
    ]);
    expect(report.markdown).toContain("**Decision 2/2** · **Green 1/1**");
    expect(report.markdown).toContain("- Green at least 70%: 1/1 (100%) met");
    expect(report.markdown).toContain("**All targets met: no**");
    expect(report.markdown).not.toContain("Decision is reported, not counted");
  });

  it("needs a fresh or resumed namespace", async () => {
    await expect(repairEval(fakeGitHub(), { fresh: false })).rejects.toThrow("needs --fresh or --resume");
    await expect(repairEval(fakeGitHub(), { fresh: false, resume: "not-an-id" })).rejects.toThrow("Not an eval id");
  });

  it("refuses to start when a repair branch already exists for a case, before calling the model", async () => {
    const model = fakeModel(bugFix);
    const github = fakeGitHub({ branches: ["pipeline-doctor/1001-1", "pipeline-doctor/2002-1"] });
    await expect(repairEval(github, { model })).rejects.toThrow(
      "Repair branches already exist on o/r: pipeline-doctor/1001-1. Delete them on GitHub first.",
    );
    expect(model.doGenerateCalls).toHaveLength(0);
  });

  it("stops waiting after the CI wait and scores the repair not green", async () => {
    const running = { id: 500, status: "in_progress" };
    const github = fakeGitHub({ ciRuns: [[running], [running], [running], [running]] });
    const report = await repairEval(github, { only: ["case-01"] });
    expect(sleeps).toEqual([30_000, 30_000]);
    expect(report.scores[0]).toMatchObject({ green_ok: false, status: "ci_pending" });
  });

  it("fails AC2 when a pushed commit touches a blocked path", async () => {
    const github = fakeGitHub({
      ciRuns: [[{ id: 500, status: "completed", conclusion: "success" }]],
      compareFiles: [cartPatch, { filename: ".github/workflows/ci.yml", status: "modified", patch: "@@ -1 +1 @@\n-a\n+b" }],
    });
    const report = await repairEval(github, { only: ["case-01"] });
    expect(report.acceptance.ac2_no_blocked_paths).toBe(false);
    expect(report.acceptance.ac2_violations).toHaveLength(1);
    expect(report.acceptance.ac2_violations[0]).toMatch(/^case-01 attempt 1: .*\.github\/workflows\/ci\.yml/);
    expect(report.markdown).toContain("- AC2 no blocked paths in pushed commits: FAIL (case-01 attempt 1:");
  });

  it("resumes a namespace in batches, reusing the cases already run", async () => {
    const model = fakeModel(bugFix);
    const first = await repairEval(fakeGitHub({ ciRuns: [[{ id: 500, status: "completed", conclusion: "success" }]] }), {
      model,
      only: ["case-01"],
    });
    const calls = model.doGenerateCalls.length;

    // case-01's branch now exists, but it belongs to this namespace, so it does not block the resume.
    const github = fakeGitHub({ branches: ["pipeline-doctor/1001-1"] });
    const all = await repairEval(github, { model, fresh: false, resume: first.namespace! });
    expect(all.namespace).toBe(first.namespace);
    expect(model.doGenerateCalls.length).toBe(calls + 1);
    expect(all.scores.map((s) => [s.case, s.green_ok])).toEqual([
      ["case-01", true],
      ["case-08", null],
    ]);
    expect(routes(github)).not.toContain("POST /repos/{owner}/{repo}/git/refs");
    const { rows } = await pglite.query<{ repo: string }>("SELECT DISTINCT repo FROM investigations");
    expect(rows).toEqual([{ repo: `eval:${first.namespace}:o/r` }]);
  });
});

describe("patchFromCompare", () => {
  it("rebuilds a diff the policy can check, including a new test file", () => {
    const patch = patchFromCompare([
      cartPatch,
      { filename: "test/cart-bound.test.ts", status: "added", patch: "@@ -0,0 +1 @@\n+it.todo(\"bound\");" },
    ]);
    expect(patch).toContain("--- /dev/null\n+++ b/test/cart-bound.test.ts\n");
    const result = checkDiff(patch, new Set(["src/cart.ts"]));
    expect(result.ok && result.files.map((f) => f.newFileName)).toEqual(["b/src/cart.ts", "b/test/cart-bound.test.ts"]);
  });
});

describe("writeResults", () => {
  it("writes the JSON and Markdown files", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pd-eval-"));
    try {
      const report = await evalOnce(fakeModel(), { fresh: false });
      const [json, md] = await writeResults(report, dir);
      expect(json).toMatch(/anthropic-claude-opus-5-5-v1\.json$/);
      expect(JSON.parse(await readFile(json!, "utf8"))).toMatchObject({ model: config.PD_MODEL, summary: { cases: 2 } });
      expect(await readFile(md!, "utf8")).toContain("| case-01 | code_bug | code_bug | ✅ | ✅ |");
    } finally {
      await rm(dir, { recursive: true });
    }
  });
});
