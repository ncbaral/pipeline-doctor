import type { GitHubClient } from "../github/app.js";
import { readTree } from "../github/tree.js";
import {
  pushRepairBranch,
  repairBranchName,
  repairCommitMessage,
  type FileMode,
  type RepairFile,
} from "../github/writer.js";
import { applyPatches, fetchOriginals, targetPath } from "../policy/apply.js";
import { checkDiff } from "../policy/diff-policy.js";

export type RepairResult = { ok: true; branch: string; sha: string } | { ok: false; reason: string };

/**
 * Policy → apply → push for one fix attempt. A patch the policy or apply refuses
 * comes back as `{ok: false}`; GitHub errors are thrown.
 */
export async function pushRepair(
  octokit: GitHubClient,
  t: { owner: string; repo: string; sha: string; runId: number; attempt: number; patch: string },
): Promise<RepairResult> {
  const tree = await readTree(octokit, t);
  const policy = checkDiff(t.patch, new Set(tree.keys()));
  if (!policy.ok) return { ok: false, reason: policy.reason };

  const modes = new Map<string, FileMode>();
  for (const f of policy.files) {
    const path = targetPath(f);
    const mode = tree.get(path);
    if (mode === undefined) modes.set(path, "100644");
    else if (mode === "100644" || mode === "100755") modes.set(path, mode);
    else return { ok: false, reason: `not a regular file (mode ${mode}): ${path}` };
  }

  const existing = policy.files.map(targetPath).filter((p) => tree.has(p));
  const originals = await fetchOriginals(octokit, t, existing);
  const applied = applyPatches(policy.files, originals);
  if (!applied.ok) return { ok: false, reason: applied.reason };

  const files: RepairFile[] = applied.changes.map((c) => ({ ...c, mode: modes.get(c.path) ?? "100644" }));
  const branch = repairBranchName(t.runId, t.attempt);
  const sha = await pushRepairBranch(octokit, {
    owner: t.owner,
    repo: t.repo,
    baseSha: t.sha,
    branch,
    message: repairCommitMessage(t.runId, t.attempt),
    files,
  });
  return { ok: true, branch, sha };
}
