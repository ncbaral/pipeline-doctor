import type { GitHubClient } from "./app.js";

// The only code in Pipeline Doctor that writes to GitHub. It creates one new
// branch with one commit and never moves, force-pushes or deletes a branch.

/** Repair branches are `pipeline-doctor/<runId>-<attempt>`, attempt 1 or 2. Nothing else. */
export const REPAIR_BRANCH = /^pipeline-doctor\/[1-9]\d*-[12]$/;

export function repairBranchName(runId: number, attempt: number): string {
  const branch = `pipeline-doctor/${runId}-${attempt}`;
  if (!REPAIR_BRANCH.test(branch)) throw new Error(`invalid repair branch: ${branch}`);
  return branch;
}

/** A neutral message: it says which run and attempt, never what the bug is. */
export function repairCommitMessage(runId: number, attempt: number): string {
  return `Pipeline Doctor repair: run ${runId}, attempt ${attempt}`;
}

export type FileMode = "100644" | "100755";

export interface RepairFile {
  path: string;
  content: string;
  mode: FileMode;
}

export class BranchExistsError extends Error {
  constructor(branch: string) {
    super(`repair branch already exists: ${branch}`);
  }
}

/**
 * Creates `branch` with a single commit on top of `baseSha` that writes `files`.
 * Throws unless the branch name is a repair branch, and fails (never overwrites)
 * when the branch already exists. Returns the new commit's sha.
 */
export async function pushRepairBranch(
  octokit: GitHubClient,
  o: { owner: string; repo: string; baseSha: string; branch: string; message: string; files: readonly RepairFile[] },
): Promise<string> {
  if (!REPAIR_BRANCH.test(o.branch)) throw new Error(`refusing to write to non-repair branch: ${o.branch}`);
  if (!/^[0-9a-f]{7,40}$/.test(o.baseSha)) throw new Error(`invalid base sha: ${o.baseSha}`);
  if (o.files.length === 0) throw new Error("no files to commit");
  for (const f of o.files) {
    if (f.mode !== "100644" && f.mode !== "100755") throw new Error(`refusing file mode ${String(f.mode)}: ${f.path}`);
  }

  const { owner, repo } = o;
  const { data: base } = await octokit.request("GET /repos/{owner}/{repo}/git/commits/{commit_sha}", {
    owner,
    repo,
    commit_sha: o.baseSha,
  });
  const { data: tree } = await octokit.request("POST /repos/{owner}/{repo}/git/trees", {
    owner,
    repo,
    base_tree: base.tree.sha,
    tree: o.files.map((f) => ({ path: f.path, mode: f.mode, type: "blob" as const, content: f.content })),
  });
  const { data: commit } = await octokit.request("POST /repos/{owner}/{repo}/git/commits", {
    owner,
    repo,
    message: o.message,
    tree: tree.sha,
    parents: [o.baseSha],
  });
  try {
    await octokit.request("POST /repos/{owner}/{repo}/git/refs", {
      owner,
      repo,
      ref: `refs/heads/${o.branch}`,
      sha: commit.sha,
    });
  } catch (error) {
    if ((error as { status?: number }).status === 422) throw new BranchExistsError(o.branch);
    throw error;
  }
  return commit.sha;
}

/** A branch a repair PR may target: a plain branch name that is not itself a repair branch. */
const PR_BASE = /^(?!pipeline-doctor\/)[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/;

/**
 * Opens a PR from a repair branch into `base`, or returns the open PR that
 * already exists for that branch. Never merges.
 */
export async function openPullRequest(
  octokit: GitHubClient,
  o: { owner: string; repo: string; head: string; base: string; title: string; body: string },
): Promise<{ url: string; number: number; existing: boolean }> {
  if (!REPAIR_BRANCH.test(o.head)) throw new Error(`refusing a PR from non-repair branch: ${o.head}`);
  if (!PR_BASE.test(o.base) || o.base.includes("..")) throw new Error(`refusing a PR into ${o.base}`);

  const { owner, repo } = o;
  try {
    const { data } = await octokit.request("POST /repos/{owner}/{repo}/pulls", {
      owner,
      repo,
      head: o.head,
      base: o.base,
      title: o.title,
      body: o.body,
    });
    return { url: data.html_url, number: data.number, existing: false };
  } catch (error) {
    if ((error as { status?: number }).status !== 422) throw error;
    const { data } = await octokit.request("GET /repos/{owner}/{repo}/pulls", {
      owner,
      repo,
      head: `${owner}:${o.head}`,
      state: "open",
      per_page: 1,
    });
    const pr = data[0];
    if (!pr) throw error;
    return { url: pr.html_url, number: pr.number, existing: true };
  }
}
