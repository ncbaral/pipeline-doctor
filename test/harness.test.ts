import { PGlite } from "@electric-sql/pglite";
import { MastraLanguageModelV2Mock } from "@mastra/core/test-utils/llm-mock";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runEval, writeResults } from "../eval/harness.js";
import type { Answer, EvalCase } from "../eval/score.js";
import type { RepairContract } from "../src/agent/contract.js";
import { createDoctor } from "../src/agent/doctor.js";
import { migrate } from "../src/db/migrate.js";
import { createRepo, type Repo } from "../src/db/repo.js";
import type { GitHubClient } from "../src/github/app.js";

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

function fakeGitHub(branches: string[] = []) {
  const request = vi.fn(async (route: string, params: Record<string, unknown>) => {
    if (route === "GET /repos/{owner}/{repo}/actions/runs/{run_id}") {
      return { data: { run_attempt: 1, head_sha: `sha${String(params.run_id)}`, head_branch: "case", name: "CI" } };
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
function fakeModel() {
  return new MastraLanguageModelV2Mock({
    doGenerate: async (options) => {
      const prompt = JSON.stringify(options.prompt);
      const contract = prompt.includes("Run 1001") ? bug : wrong;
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
  const { octokit } = fakeGitHub(opts.branches);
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
