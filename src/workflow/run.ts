import { MAX_FIX_ATTEMPTS, STALE_RUNNING_MINUTES, type Source } from "../db/repo.js";
import { loadRun } from "../github/runs.js";
import { createInvestigateWorkflow, type InvestigateDeps } from "./investigate.js";

export interface RunRequest {
  /** The investigations.repo value: owner/repo, or an eval namespace such as eval:<id>:owner/repo. */
  repoKey: string;
  owner: string;
  repo: string;
  runId: number;
  attempt?: number;
  source: Source;
}

const REPO_KEY = /^(?:eval:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):)?([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/;

/** Splits an investigations.repo value into the repository and, for an eval namespace, the eval id. */
export function parseRepoKey(key: string): { owner: string; repo: string; evalId: string | null } | null {
  const m = REPO_KEY.exec(key);
  if (!m?.[2] || !m[3] || [m[2], m[3]].some((part) => /^\.+$/.test(part))) return null;
  return { owner: m[2], repo: m[3], evalId: m[1] ?? null };
}

export type RunOutcome =
  | { ran: true; id: string; status: string; costUsd: number; reason?: string }
  | { ran: false; id: string; status: string; note: string };

/**
 * Creates (or dedupes) the investigation for a failed run and diagnoses it when it is new,
 * still queued, or left running by an interrupted run. Shared by `pd investigate` and `pd eval`.
 */
export async function investigateRun(
  deps: InvestigateDeps,
  req: RunRequest,
  log: (line: string) => void = () => {},
): Promise<RunOutcome> {
  const { repo: db } = deps;
  const bundle = await loadRun(deps.octokit, req.owner, req.repo, req.runId, req.attempt);
  const inv = await db.createInvestigation({
    repo: req.repoKey,
    runId: req.runId,
    attempt: bundle.attempt,
    headSha: bundle.headSha,
    source: req.source,
  });

  let label = inv.created ? "created" : "resuming queued";
  if (inv.status === "running") {
    const reclaimed = await db.reclaimStale(inv.id);
    if (!reclaimed) {
      return {
        ran: false,
        id: inv.id,
        status: "running",
        note: `running for less than ${STALE_RUNNING_MINUTES} minutes; another run may be active`,
      };
    }
    if (reclaimed === "failed") {
      return {
        ran: false,
        id: inv.id,
        status: "failed",
        note: `failed: the interrupted run used the last of ${MAX_FIX_ATTEMPTS} attempts`,
      };
    }
    label = "recovered interrupted run";
  } else if (inv.status !== "queued") {
    return { ran: false, id: inv.id, status: inv.status, note: inv.status };
  }
  log(`${label}: ${inv.id}`);

  const run = await createInvestigateWorkflow(deps).createRun();
  const result = await run.start({
    inputData: { investigationId: inv.id, owner: req.owner, repo: req.repo, runId: req.runId, attempt: bundle.attempt },
  });
  if (result.status !== "success") {
    throw new Error(`Workflow ${result.status}: ${"error" in result ? String(result.error) : ""}`);
  }
  return { ran: true, id: inv.id, ...result.result };
}
