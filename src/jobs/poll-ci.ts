import { MAX_FIX_ATTEMPTS, type AwaitingCi } from "../db/repo.js";
import { REPAIR_BRANCH } from "../github/writer.js";
import { createInvestigateWorkflow, type InvestigateDeps } from "../workflow/investigate.js";

/** How long a pushed repair may wait for its CI run to appear before it counts as not validated. */
export const CI_START_TIMEOUT_MINUTES = 30;

export type PollResult = "waiting" | "running" | "passed" | "retried" | "not_validated" | "error";

export interface PollLine {
  id: string;
  branch: string | null;
  result: PollResult;
  detail: string;
}

export interface PollDeps extends InvestigateDeps {
  now?: () => Date;
}

/**
 * One pass over every investigation in `awaiting_ci`: record finished CI runs,
 * retry a failed first attempt, and end a failed last attempt as fix_not_validated.
 * A passed run is recorded and left for Step 5.5 to open the PR.
 */
export async function pollAwaitingCi(deps: PollDeps): Promise<PollLine[]> {
  const lines: PollLine[] = [];
  for (const inv of await deps.repo.listAwaitingCi()) {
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

  if (inv.ci_conclusion === "success") return line("passed", "CI passed; the PR comes in Step 5.5");
  if (!branch || !REPAIR_BRANCH.test(branch) || !inv.repair_sha) throw new Error("no repair branch or commit recorded");
  const [owner, repo] = inv.repo.split("/");
  if (!owner || !repo || inv.repo.includes(":")) throw new Error(`not a repository: ${inv.repo}`);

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
  if (conclusion === "success") return line("passed", `CI run ${run.id} passed; the PR comes in Step 5.5`);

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
