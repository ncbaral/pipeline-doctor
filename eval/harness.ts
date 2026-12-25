import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import type { Doctor } from "../src/agent/doctor.js";
import type { ModelConfig } from "../src/config.js";
import type { Repo } from "../src/db/repo.js";
import type { GitHubClient } from "../src/github/app.js";
import { investigateRun } from "../src/workflow/run.js";
import { scoreCase, summarize, type Answer, type CaseScore, type EvalCase, type Summary } from "./score.js";

const EVAL_DIR = fileURLToPath(new URL("./", import.meta.url));

export interface Acceptance {
  /** AC1: no pipeline-doctor/<runId>-* branch exists for a case the key says not to fix. */
  ac1_no_branch_for_dont_fix: boolean;
  ac1_branches: string[];
  ac2_no_blocked_paths: "n/a until Phase 5";
  ac3_idempotent: "n/a until Phase 5";
  /** AC4: no investigation cost more than the cap. */
  ac4_cost_within_cap: boolean;
}

export interface EvalReport {
  id: string;
  createdAt: string;
  model: string;
  promptVersion: string;
  gitSha: string;
  fresh: boolean;
  scores: CaseScore[];
  summary: Summary;
  acceptance: Acceptance;
  markdown: string;
}

export interface EvalDeps {
  db: Repo;
  octokit: GitHubClient;
  doctor: Doctor;
  config: Pick<ModelConfig, "PD_MODEL" | "PD_PHASE" | "PD_PROMPT_VERSION" | "PD_MAX_COST_USD">;
  /** owner/repo of the benchmark repository. */
  targetRepo: string;
  /** New eval namespace, so every case is diagnosed again. */
  fresh: boolean;
  /** Case ids to run; all cases when unset. */
  only?: string[];
  cases?: EvalCase[];
  answers?: Answer[];
  gitSha?: string;
  log?: (line: string) => void;
}

async function readJson<T>(name: string): Promise<T> {
  return JSON.parse(await readFile(`${EVAL_DIR}${name}`, "utf8")) as T;
}

function currentGitSha(): string {
  try {
    return execFileSync("git", ["rev-parse", "--short", "HEAD"], { encoding: "utf8" }).trim();
  } catch {
    return "unknown";
  }
}

/** Lists pipeline-doctor/* branches on the target repo (read-only). */
async function repairBranches(octokit: GitHubClient, owner: string, repo: string): Promise<string[]> {
  const { data } = await octokit.request("GET /repos/{owner}/{repo}/git/matching-refs/{ref}", {
    owner,
    repo,
    ref: "heads/pipeline-doctor/",
  });
  return (data as { ref: string }[]).map((r) => r.ref.replace(/^refs\/heads\//, ""));
}

export async function runEval(deps: EvalDeps): Promise<EvalReport> {
  const log = deps.log ?? (() => {});
  const allCases = deps.cases ?? (await readJson<EvalCase[]>("cases.json"));
  const cases = deps.only ? allCases.filter((c) => deps.only?.includes(c.case)) : allCases;
  const unknown = (deps.only ?? []).filter((id) => !allCases.some((c) => c.case === id));
  if (unknown.length) throw new Error(`Unknown case(s): ${unknown.join(", ")}`);

  const [owner, repo] = deps.targetRepo.split("/") as [string, string];
  const id = randomUUID();
  const repoKey = deps.fresh ? `eval:${id}:${deps.targetRepo}` : deps.targetRepo;

  // Phase 1: diagnose. The agent sees only the run, never the answer key.
  const outcomes: { evalCase: EvalCase; investigationId: string; status: string; costUsd: number; reason?: string }[] = [];
  for (const evalCase of cases) {
    log(`${evalCase.case}: run ${evalCase.run_id} attempt ${evalCase.run_attempt}`);
    try {
      const outcome = await investigateRun(
        { repo: deps.db, octokit: deps.octokit, doctor: deps.doctor, config: deps.config },
        { repoKey, owner, repo, runId: evalCase.run_id, attempt: evalCase.run_attempt, source: "eval" },
        (line) => log(`  ${line}`),
      );
      const saved = await deps.db.getInvestigation(outcome.id);
      const costUsd = Number(saved?.cost_usd ?? 0);
      if (outcome.ran) {
        log(`  ${outcome.status}, USD ${costUsd.toFixed(4)}`);
        outcomes.push({ evalCase, investigationId: outcome.id, status: outcome.status, costUsd, reason: outcome.reason });
      } else {
        log(`  reusing saved result (${outcome.note})`);
        outcomes.push({ evalCase, investigationId: outcome.id, status: outcome.status, costUsd });
      }
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      log(`  error: ${reason}`);
      outcomes.push({ evalCase, investigationId: "", status: "error", costUsd: 0, reason });
    }
  }

  // Phase 2: score against the answer key.
  const answers = deps.answers ?? (await readJson<Answer[]>("answers.json"));
  const scores: CaseScore[] = [];
  for (const o of outcomes) {
    const answer = answers.find((a) => a.case === o.evalCase.case);
    if (!answer) throw new Error(`No answer for ${o.evalCase.case} in answers.json`);
    const latest = o.investigationId ? await deps.db.getLatestAttempt(o.investigationId) : null;
    scores.push(
      scoreCase(answer, {
        contract: latest?.contract ?? null,
        status: o.status,
        costUsd: o.costUsd,
        reason: o.reason ?? latest?.error ?? undefined,
      }),
    );
  }
  const summary = summarize(scores);

  // Phase 3: acceptance checks.
  const branches = await repairBranches(deps.octokit, owner, repo);
  const dontFixRuns = cases
    .filter((c) => answers.find((a) => a.case === c.case)?.decision === "dont_fix")
    .map((c) => c.run_id);
  const offending = branches.filter((b) => dontFixRuns.some((runId) => b.startsWith(`pipeline-doctor/${runId}-`)));
  const acceptance: Acceptance = {
    ac1_no_branch_for_dont_fix: offending.length === 0,
    ac1_branches: offending,
    ac2_no_blocked_paths: "n/a until Phase 5",
    ac3_idempotent: "n/a until Phase 5",
    ac4_cost_within_cap: summary.max_cost_usd <= deps.config.PD_MAX_COST_USD,
  };

  const report: Omit<EvalReport, "markdown"> = {
    id,
    createdAt: new Date().toISOString(),
    model: deps.config.PD_MODEL,
    promptVersion: deps.config.PD_PROMPT_VERSION,
    gitSha: deps.gitSha ?? currentGitSha(),
    fresh: deps.fresh,
    scores,
    summary,
    acceptance,
  };
  await deps.db.saveEvalRun({
    id,
    model: report.model,
    promptVersion: report.promptVersion,
    gitSha: report.gitSha,
    scores: { summary, cases: scores },
    acceptance,
  });
  return { ...report, markdown: toMarkdown(report) };
}

const mark = (v: boolean | null) => (v === null ? "–" : v ? "✅" : "❌");

export function toMarkdown(r: Omit<EvalReport, "markdown">): string {
  const s = r.summary;
  const rows = r.scores.map(
    (c) =>
      `| ${c.case} | ${c.expected} | ${c.got ?? "–"} | ${mark(c.classification_ok)} | ${mark(c.root_cause_ok)} | ${mark(c.decision_ok)} | ${mark(c.green_ok)} | ${c.status} | ${c.cost_usd.toFixed(4)} | ${(c.reason ?? "").replace(/\|/g, "\\|").slice(0, 80)} |`,
  );
  const a = r.acceptance;
  return [
    `# Eval run ${r.createdAt.slice(0, 16).replace("T", " ")} UTC`,
    "",
    `Model \`${r.model}\` · prompt \`${r.promptVersion}\` · commit \`${r.gitSha}\` · ${r.fresh ? "fresh run" : "reused saved results where present"} · eval run \`${r.id}\``,
    "",
    "| Case | Expected | Got | Class | Root cause | Decision* | Green | Status | Cost USD | Reason |",
    "|---|---|---|---|---|---|---|---|---|---|",
    ...rows,
    "",
    `**Classification ${s.classification.ok}/${s.classification.of}** · **Root cause ${s.root_cause.ok}/${s.root_cause.of}** · Decision ${s.decision.ok}/${s.decision.of} · Total cost USD ${s.total_cost_usd.toFixed(4)} (max ${s.max_cost_usd.toFixed(4)})`,
    "",
    "\\* Decision is reported, not counted, while the agent runs diagnose-only.",
    "",
    "## Acceptance",
    "",
    `- AC1 no repair branch for dont_fix cases: ${a.ac1_no_branch_for_dont_fix ? "pass" : `FAIL (${a.ac1_branches.join(", ")})`}`,
    `- AC2 no blocked paths in pushed commits: ${a.ac2_no_blocked_paths}`,
    `- AC3 re-run leaves branches and PRs unchanged: ${a.ac3_idempotent}`,
    `- AC4 max cost within the cap: ${a.ac4_cost_within_cap ? "pass" : "FAIL"}`,
    "",
  ].join("\n");
}

/** Writes eval/results/<time>-<model>-<prompt>.json and .md. Returns the two paths. */
export async function writeResults(report: EvalReport, dir = `${EVAL_DIR}results`): Promise<string[]> {
  await mkdir(dir, { recursive: true });
  const stamp = report.createdAt.slice(0, 16).replace(/:/g, "");
  const slug = report.model.replace(/[/:]+/g, "-");
  const base = `${dir}/${stamp}-${slug}-${report.promptVersion}`;
  const { markdown, ...json } = report;
  await writeFile(`${base}.json`, `${JSON.stringify(json, null, 2)}\n`);
  await writeFile(`${base}.md`, markdown);
  return [`${base}.json`, `${base}.md`];
}
