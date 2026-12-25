import { MAX_FIX_ATTEMPTS, type AwaitingCi } from "../db/repo.js";
import type { GitHubClient } from "../github/app.js";
import { prTitle, renderPrBody } from "../github/pr-body.js";
import { openPullRequest, REPAIR_BRANCH } from "../github/writer.js";
import { createInvestigateWorkflow, type InvestigateDeps } from "../workflow/investigate.js";
import { parseRepoKey } from "../workflow/run.js";

/** How long a pushed repair may wait for its CI run to appear before it counts as not validated. */
export const CI_START_TIMEOUT_MINUTES = 30;

/** `passed` is a green eval repair: eval investigations never open a PR. */
export type PollResult = "waiting" | "running" | "passed" | "pr_opened" | "retried" | "not_validated" | "error";

export interface PollLine {
  id: string;
  branch: string | null;
  result: PollResult;
  detail: string;
}

export interface PollDeps extends InvestigateDeps {
  now?: () => Date;
  /** Polls only the investigations this returns true for; all of them when unset. */
  only?: (inv: AwaitingCi) => boolean;
}

/**
 * One pass over every investigation in `awaiting_ci`: record finished CI runs,
 * retry a failed first attempt, and end a failed last attempt as fix_not_validated.
 * A passed run opens the PR, except in an eval namespace, where it only counts as passed.
 */
export async function pollAwaitingCi(deps: PollDeps): Promise<PollLine[]> {
  const lines: PollLine[] = [];
  for (const inv of await deps.repo.listAwaitingCi()) {
    if (deps.only && !deps.only(inv)) continue;
    try {
      lines.push(await pollOne(deps, inv));
    } catch (error) {
      lines.push({
        id: inv.id,
        branch: inv.repair_branch,
        result: "error",
        detail: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return lines;
}

async function pollOne(deps: PollDeps, inv: AwaitingCi): Promise<PollLine> {
  const { repo: db, octokit } = deps;
  const n = inv.fix_attempts;
  const branch = inv.repair_branch;
  const line = (result: PollResult, detail: string): PollLine => ({ id: inv.id, branch, result, detail });

  if (!branch || !REPAIR_BRANCH.test(branch) || !inv.repair_sha) throw new Error("no repair branch or commit recorded");
  const key = parseRepoKey(inv.repo);
  if (!key) throw new Error(`not a repository: ${inv.repo}`);
  const { owner, repo } = key;
  const passed = (ciRunId: number) =>
    key.evalId === null
      ? openPr(deps, inv, { owner, repo, branch, ciRunId })
      : line("passed", `CI run ${ciRunId} passed; eval runs open no PR`);

  if (inv.ci_conclusion === "success" && inv.ci_run_id !== null) return passed(Number(inv.ci_run_id));

  const { data } = await octokit.request("GET /repos/{owner}/{repo}/actions/runs", {
    owner,
    repo,
    branch,
    head_sha: inv.repair_sha,
    event: "push",
    per_page: 10,
  });
  const run = data.workflow_runs[0];

  if (!run) {
    const ageMinutes = ((deps.now?.() ?? new Date()).getTime() - new Date(inv.updated_at).getTime()) / 60_000;
    if (ageMinutes < CI_START_TIMEOUT_MINUTES) return line("waiting", "no CI run yet");
    const error = `no CI run within ${CI_START_TIMEOUT_MINUTES} minutes`;
    await db.recordCi(inv.id, n, { runId: null, conclusion: "missing", error });
    await db.finish(inv.id, "fix_not_validated");
    return line("not_validated", error);
  }
  if (run.status !== "completed") return line("running", `CI run ${run.id} is ${run.status ?? "queued"}`);

  const runId = Number(run.id);
  const conclusion = run.conclusion ?? "unknown";
  await db.recordCi(inv.id, n, { runId, conclusion });
  if (conclusion === "success") return passed(runId);

  if (n >= MAX_FIX_ATTEMPTS) {
    await db.finish(inv.id, "fix_not_validated");
    return line("not_validated", `CI run ${run.id} ended ${conclusion} on attempt ${n} of ${MAX_FIX_ATTEMPTS}`);
  }

  const workflow = await createInvestigateWorkflow(deps).createRun();
  const result = await workflow.start({
    inputData: {
      investigationId: inv.id,
      owner,
      repo,
      runId: Number(inv.run_id),
      attempt: inv.run_attempt,
      retry: { ciRunId: runId, previousEdits: inv.contract?.edits ?? [] },
    },
  });
  if (result.status !== "success") throw new Error(`retry workflow ${result.status}`);
  const out = result.result;
  const detail = `CI run ${run.id} ended ${conclusion}; attempt ${n + 1} is ${out.status}${out.reason ? ` (${out.reason})` : ""}`;
  return {
    id: inv.id,
    branch: (await db.getInvestigation(inv.id))?.repair_branch ?? branch,
    result: "retried",
    detail,
  };
}

/** The branch the failed run ran on, which the PR targets. */
async function baseBranch(octokit: GitHubClient, owner: string, repo: string, runId: number): Promise<string> {
  const { data } = await octokit.request("GET /repos/{owner}/{repo}/actions/runs/{run_id}", {
    owner,
    repo,
    run_id: runId,
  });
  if (!data.head_branch) throw new Error(`run ${runId} has no branch`);
  return data.head_branch;
}

async function openPr(
  deps: PollDeps,
  inv: AwaitingCi,
  t: { owner: string; repo: string; branch: string; ciRunId: number },
): Promise<PollLine> {
  const { repo: db, octokit } = deps;
  if (!inv.contract || !inv.repair_sha) throw new Error("no contract or repair commit recorded");
  const runId = Number(inv.run_id);
  const base = await baseBranch(octokit, t.owner, t.repo, runId);
  const { data: compare } = await octokit.request("GET /repos/{owner}/{repo}/compare/{basehead}", {
    owner: t.owner,
    repo: t.repo,
    basehead: `${inv.head_sha}...${inv.repair_sha}`,
  });
  const diff = (compare.files ?? []).map((f) => ({ file: f.filename, patch: f.patch ?? "(no text diff)" }));
  const pr = await openPullRequest(octokit, {
    owner: t.owner,
    repo: t.repo,
    head: t.branch,
    base,
    title: prTitle(runId, inv.fix_attempts),
    body: renderPrBody({
      owner: t.owner,
      repo: t.repo,
      runId,
      ciRunId: t.ciRunId,
      contract: inv.contract,
      diff,
      model: inv.model,
      promptVersion: inv.prompt_version,
      costUsd: Number(inv.cost_usd),
    }),
  });
  await db.markPrOpened(inv.id, pr.url);
  return {
    id: inv.id,
    branch: t.branch,
    result: "pr_opened",
    detail: `CI run ${t.ciRunId} passed; ${pr.existing ? "found existing" : "opened"} ${pr.url}`,
  };
}
