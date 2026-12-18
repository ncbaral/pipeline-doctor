import type { GitHubClient } from "./app.js";

export interface FailedJob {
  id: number;
  name: string;
  failedSteps: string[];
  log: string;
}

export interface RunBundle {
  owner: string;
  repo: string;
  runId: number;
  attempt: number;
  headSha: string;
  headBranch: string;
  workflowName: string;
  failedJobs: FailedJob[];
}

function logToText(data: unknown): string {
  if (typeof data === "string") return data;
  if (data instanceof ArrayBuffer) return new TextDecoder().decode(data);
  if (ArrayBuffer.isView(data)) return new TextDecoder().decode(data);
  return String(data ?? "");
}

export async function loadRun(
  octokit: GitHubClient,
  owner: string,
  repo: string,
  runId: number,
  attempt?: number,
): Promise<RunBundle> {
  const { data: run } = await octokit.request("GET /repos/{owner}/{repo}/actions/runs/{run_id}", {
    owner,
    repo,
    run_id: runId,
  });
  const runAttempt = attempt ?? run.run_attempt ?? 1;

  const { data: jobs } = await octokit.request(
    "GET /repos/{owner}/{repo}/actions/runs/{run_id}/attempts/{attempt_number}/jobs",
    { owner, repo, run_id: runId, attempt_number: runAttempt, per_page: 100 },
  );

  const failedJobs: FailedJob[] = [];
  for (const job of jobs.jobs.filter((j) => j.conclusion === "failure")) {
    const { data: log } = await octokit.request("GET /repos/{owner}/{repo}/actions/jobs/{job_id}/logs", {
      owner,
      repo,
      job_id: job.id,
    });
    failedJobs.push({
      id: Number(job.id),
      name: job.name,
      failedSteps: (job.steps ?? []).filter((s) => s.conclusion === "failure").map((s) => s.name),
      log: logToText(log),
    });
  }

  return {
    owner,
    repo,
    runId,
    attempt: runAttempt,
    headSha: run.head_sha,
    headBranch: run.head_branch ?? "",
    workflowName: run.name ?? "",
    failedJobs,
  };
}
