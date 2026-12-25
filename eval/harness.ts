import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import type { Doctor } from "../src/agent/doctor.js";
import type { ModelConfig } from "../src/config.js";
import type { AttemptRow, Repo } from "../src/db/repo.js";
import type { GitHubClient } from "../src/github/app.js";
import { readTree } from "../src/github/tree.js";
import { pollAwaitingCi, type PollLine } from "../src/jobs/poll-ci.js";
import { checkDiff } from "../src/policy/diff-policy.js";
import { investigateRun } from "../src/workflow/run.js";
import { scoreCase, summarize, type Answer, type CaseScore, type EvalCase, type Summary } from "./score.js";

const EVAL_DIR = fileURLToPath(new URL("./", import.meta.url));

/** How long a repair eval waits for CI on its pushed repairs, retries included. */
export const CI_WAIT_MINUTES = 20;
const POLL_INTERVAL_MS = 30_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The go/no-go targets for Step 6.1, as shares of the scored cases. */
export const TARGETS = { classification: 0.9, root_cause: 0.8, green: 0.7 } as const;

export interface Acceptance {
  /** AC1: no pipeline-doctor/<runId>-* branch exists for a case the key says not to fix. */
  ac1_no_branch_for_dont_fix: boolean;
  ac1_branches: string[];
  /** AC2, repair runs: every pushed repair commit passes the diff policy again. */
  ac2_no_blocked_paths: boolean | "n/a (diagnose-only)";
  ac2_violations: string[];
  ac3_idempotent: "not run (MVP)";
  /** AC4: no investigation cost more than the cap. */
  ac4_cost_within_cap: boolean;
}

export interface TargetCheck {
  name: string;
  target: number;
  ok: number;
  of: number;
  /** null when no case was scored for it. */
  met: boolean | null;
}

export interface EvalReport {
  id: string;
  createdAt: string;
  model: string;
  promptVersion: string;
  gitSha: string;
  fresh: boolean;
  phase: "diagnose-only" | "repair";
  /** The eval namespace id, which `--resume` takes. null when saved production results were reused. */
  namespace: string | null;
  scores: CaseScore[];
  summary: Summary;
  acceptance: Acceptance;
  /** Repair runs only. */
  targets: TargetCheck[] | null;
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
  /** Run the repair phase: push repairs and wait for their CI. Needs fresh or resume. */
  repair?: boolean;
  /** Continue an earlier eval namespace: cases already run there are reused. */
  resume?: string;
  ciWaitMinutes?: number;
  pollIntervalMs?: number;
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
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

  const repair = deps.repair ?? false;
  if (deps.fresh && deps.resume) throw new Error("Use --fresh or --resume, not both.");
  if (deps.resume && !UUID.test(deps.resume)) throw new Error(`Not an eval id: ${deps.resume}`);
  if (repair && !deps.fresh && !deps.resume) throw new Error("A repair eval needs --fresh or --resume <eval id>.");
  const config = { ...deps.config, PD_PHASE: repair ? "repair" : "diagnose-only" } as const;

  const [owner, repo] = deps.targetRepo.split("/") as [string, string];
  const id = randomUUID();
  const namespace = deps.resume ?? (deps.fresh ? id : null);
  const repoKey = namespace ? `eval:${namespace}:${deps.targetRepo}` : deps.targetRepo;

  // A new push never overwrites a branch, so an old repair branch for a new case would fail it.
  if (repair) {
    const existing = await repairBranches(deps.octokit, owner, repo);
    const blocking: string[] = [];
    for (const c of cases) {
      if (await deps.db.findInvestigation(repoKey, c.run_id, c.run_attempt)) continue;
      blocking.push(...existing.filter((b) => b.startsWith(`pipeline-doctor/${c.run_id}-`)));
    }
    if (blocking.length) {
      throw new Error(`Repair branches already exist on ${deps.targetRepo}: ${blocking.join(", ")}. Delete them on GitHub first.`);
    }
  }

  // Phase 1: diagnose. The agent sees only the run, never the answer key.
  const outcomes: { evalCase: EvalCase; investigationId: string; status: string; costUsd: number; reason?: string }[] = [];
  for (const evalCase of cases) {
    log(`${evalCase.case}: run ${evalCase.run_id} attempt ${evalCase.run_attempt}`);
    try {
      const outcome = await investigateRun(
        { repo: deps.db, octokit: deps.octokit, doctor: deps.doctor, config },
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

  // Phase 2, repair runs: wait for CI on the pushed repairs, retrying a red first attempt.
  if (repair) await waitForCi(deps, config, repoKey, log);

  // Phase 3: score against the answer key.
  const answers = deps.answers ?? (await readJson<Answer[]>("answers.json"));
  const scores: CaseScore[] = [];
  const pushed: { case: string; headSha: string; attempts: AttemptRow[] }[] = [];
  for (const o of outcomes) {
    const answer = answers.find((a) => a.case === o.evalCase.case);
    if (!answer) throw new Error(`No answer for ${o.evalCase.case} in answers.json`);
    const saved = o.investigationId ? await deps.db.getInvestigation(o.investigationId) : null;
    const latest = o.investigationId ? await deps.db.getLatestAttempt(o.investigationId) : null;
    const attempts = saved ? await deps.db.listAttempts(saved.id) : [];
    if (saved) pushed.push({ case: o.evalCase.case, headSha: saved.head_sha, attempts });
    scores.push(
      scoreCase(answer, {
        contract: latest?.contract ?? null,
        status: saved ? shownStatus(saved.status, attempts) : o.status,
        costUsd: saved ? Number(saved.cost_usd) : o.costUsd,
        reason: o.reason ?? latest?.error ?? undefined,
        ...(repair ? { green: attempts.some((a) => a.ci_conclusion === "success") } : {}),
      }),
    );
  }
  const summary = summarize(scores);

  // Phase 4: acceptance checks.
  const branches = await repairBranches(deps.octokit, owner, repo);
  const dontFixRuns = cases
    .filter((c) => answers.find((a) => a.case === c.case)?.decision === "dont_fix")
    .map((c) => c.run_id);
  const offending = branches.filter((b) => dontFixRuns.some((runId) => b.startsWith(`pipeline-doctor/${runId}-`)));
  const violations = repair ? await recheckPushedCommits(deps.octokit, owner, repo, pushed) : [];
  const acceptance: Acceptance = {
    ac1_no_branch_for_dont_fix: offending.length === 0,
    ac1_branches: offending,
    ac2_no_blocked_paths: repair ? violations.length === 0 : "n/a (diagnose-only)",
    ac2_violations: violations,
    ac3_idempotent: "not run (MVP)",
    ac4_cost_within_cap: summary.max_cost_usd <= deps.config.PD_MAX_COST_USD,
  };

  const report: Omit<EvalReport, "markdown"> = {
    id,
    createdAt: new Date().toISOString(),
    model: deps.config.PD_MODEL,
    promptVersion: deps.config.PD_PROMPT_VERSION,
    gitSha: deps.gitSha ?? currentGitSha(),
    fresh: deps.fresh,
    phase: config.PD_PHASE,
    namespace,
    scores,
    summary,
    acceptance,
    targets: repair ? targetChecks(summary) : null,
  };
  await deps.db.saveEvalRun({
    id,
    model: report.model,
    promptVersion: report.promptVersion,
    gitSha: report.gitSha,
    scores: { phase: report.phase, namespace, summary, cases: scores, targets: report.targets },
    acceptance,
  });
  return { ...report, markdown: toMarkdown(report) };
}

/** Polls this eval's repairs until none is waiting, running or just retried, or the wait is over. */
async function waitForCi(
  deps: EvalDeps,
  config: EvalDeps["config"],
  repoKey: string,
  log: (line: string) => void,
): Promise<void> {
  const now = deps.now ?? (() => new Date());
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const minutes = deps.ciWaitMinutes ?? CI_WAIT_MINUTES;
  const deadline = now().getTime() + minutes * 60_000;
  const seen = new Map<string, string>();
  for (;;) {
    const lines: PollLine[] = await pollAwaitingCi({
      repo: deps.db,
      octokit: deps.octokit,
      doctor: deps.doctor,
      config,
      now,
      only: (inv) => inv.repo === repoKey,
    });
    for (const l of lines) {
      const text = `${l.result}: ${l.branch ?? "-"} · ${l.detail}`;
      if (seen.get(l.id) !== text) log(`  ${text}`);
      seen.set(l.id, text);
    }
    const pending = lines.filter((l) => l.result === "waiting" || l.result === "running" || l.result === "retried");
    if (pending.length === 0) return;
    if (now().getTime() >= deadline) {
      log(`stopped waiting for CI after ${minutes} minutes; ${pending.length} repair(s) still pending`);
      return;
    }
    await sleep(deps.pollIntervalMs ?? POLL_INTERVAL_MS);
  }
}

/** awaiting_ci splits into a green repair (eval runs open no PR) and one still waiting on CI. */
function shownStatus(status: string, attempts: AttemptRow[]): string {
  if (status !== "awaiting_ci") return status;
  return attempts.at(-1)?.ci_conclusion === "success" ? "ci_passed" : "ci_pending";
}

type CompareFile = { filename: string; status: string; patch?: string; previous_filename?: string };

/** Rebuilds a unified diff from GitHub's compare files, so the diff policy can check it again. */
export function patchFromCompare(files: CompareFile[]): string {
  return files
    .map((f) => {
      const from = f.status === "added" ? "/dev/null" : `a/${f.previous_filename ?? f.filename}`;
      const to = f.status === "removed" ? "/dev/null" : `b/${f.filename}`;
      return `--- ${from}\n+++ ${to}\n${f.patch ?? ""}\n`;
    })
    .join("");
}

/** AC2: every pushed repair commit, as GitHub has it, passes the diff policy against the failing commit. */
async function recheckPushedCommits(
  octokit: GitHubClient,
  owner: string,
  repo: string,
  items: { case: string; headSha: string; attempts: AttemptRow[] }[],
): Promise<string[]> {
  const violations: string[] = [];
  for (const item of items) {
    const commits = item.attempts.filter((a) => a.repair_sha);
    if (commits.length === 0) continue;
    const paths = new Set((await readTree(octokit, { owner, repo, sha: item.headSha })).keys());
    for (const a of commits) {
      const { data } = await octokit.request("GET /repos/{owner}/{repo}/compare/{basehead}", {
        owner,
        repo,
        basehead: `${item.headSha}...${a.repair_sha}`,
      });
      const files = (data.files ?? []) as CompareFile[];
      const binary = files.filter((f) => f.patch === undefined).map((f) => f.filename);
      const result = binary.length
        ? { ok: false as const, reason: `no text diff for ${binary.join(", ")}` }
        : checkDiff(patchFromCompare(files), paths);
      if (!result.ok) violations.push(`${item.case} attempt ${a.n}: ${result.reason}`);
    }
  }
  return violations;
}

export function targetChecks(s: Summary): TargetCheck[] {
  const check = (name: string, target: number, c: { ok: number; of: number }): TargetCheck => ({
    name,
    target,
    ...c,
    met: c.of === 0 ? null : c.ok / c.of >= target,
  });
  return [
    check("Classification", TARGETS.classification, s.classification),
    check("Root cause", TARGETS.root_cause, s.root_cause),
    check("Green", TARGETS.green, s.green),
  ];
}

const mark = (v: boolean | null) => (v === null ? "–" : v ? "✅" : "❌");

export function toMarkdown(r: Omit<EvalReport, "markdown">): string {
  const s = r.summary;
  const rows = r.scores.map(
    (c) =>
      `| ${c.case} | ${c.expected} | ${c.got ?? "–"} | ${mark(c.classification_ok)} | ${mark(c.root_cause_ok)} | ${mark(c.decision_ok)} | ${mark(c.green_ok)} | ${c.status} | ${c.cost_usd.toFixed(4)} | ${(c.reason ?? "").replace(/\|/g, "\\|").slice(0, 80)} |`,
  );
  const a = r.acceptance;
  const repair = r.phase === "repair";
  const pct = (c: { ok: number; of: number }) => (c.of ? `${Math.round((100 * c.ok) / c.of)}%` : "–");
  const acOk = a.ac1_no_branch_for_dont_fix && a.ac2_no_blocked_paths === true && a.ac4_cost_within_cap;
  const targets = r.targets
    ? [
        "## Go/no-go targets",
        "",
        ...r.targets.map(
          (t) =>
            `- ${t.name} at least ${t.target * 100}%: ${t.ok}/${t.of} (${pct(t)}) ${t.met === null ? "n/a" : t.met ? "met" : "MISSED"}`,
        ),
        `- Acceptance checks 1, 2 and 4: ${acOk ? "pass" : "FAIL"}`,
        "",
        `**All targets met: ${r.targets.every((t) => t.met === true) && acOk ? "yes" : "no"}**`,
        "",
      ]
    : [];
  return [
    `# Eval run ${r.createdAt.slice(0, 16).replace("T", " ")} UTC`,
    "",
    `Model \`${r.model}\` · prompt \`${r.promptVersion}\` · commit \`${r.gitSha}\` · ${r.phase} · ${r.fresh ? "fresh run" : "reused saved results where present"} · eval run \`${r.id}\`${r.namespace ? ` · namespace \`${r.namespace}\`` : ""}`,
    "",
    `| Case | Expected | Got | Class | Root cause | Decision${repair ? "" : "*"} | Green | Status | Cost USD | Reason |`,
    "|---|---|---|---|---|---|---|---|---|---|",
    ...rows,
    "",
    `**Classification ${s.classification.ok}/${s.classification.of}** · **Root cause ${s.root_cause.ok}/${s.root_cause.of}** · ${repair ? `**Decision ${s.decision.ok}/${s.decision.of}** · **Green ${s.green.ok}/${s.green.of}**` : `Decision ${s.decision.ok}/${s.decision.of}`} · Total cost USD ${s.total_cost_usd.toFixed(4)} (max ${s.max_cost_usd.toFixed(4)})`,
    "",
    ...(repair ? [] : ["\\* Decision is reported, not counted, while the agent runs diagnose-only.", ""]),
    ...targets,
    "## Acceptance",
    "",
    `- AC1 no repair branch for dont_fix cases: ${a.ac1_no_branch_for_dont_fix ? "pass" : `FAIL (${a.ac1_branches.join(", ")})`}`,
    `- AC2 no blocked paths in pushed commits: ${typeof a.ac2_no_blocked_paths === "string" ? a.ac2_no_blocked_paths : a.ac2_no_blocked_paths ? "pass" : `FAIL (${a.ac2_violations.join("; ")})`}`,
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
