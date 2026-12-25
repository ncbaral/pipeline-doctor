import type { Edit } from "../agent/contract.js";
import { pathRefusal } from "../agent/tools.js";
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
import { buildPatch } from "../policy/edits.js";

export type RepairResult = { ok: true; branch: string; sha: string } | { ok: false; reason: string };

/**
 * Edits → diff → policy → apply → push for one fix attempt. A change the policy
 * or apply refuses comes back as `{ok: false}`; GitHub errors are thrown.
 */
export async function pushRepair(
  octokit: GitHubClient,
  t: { owner: string; repo: string; sha: string; runId: number; attempt: number; edits: readonly Edit[] },
): Promise<RepairResult> {
  const tree = await readTree(octokit, t);

  // Secret and credential files are refused before our code reads them.
  for (const e of t.edits) {
    const refusal = pathRefusal(e.file);
    if (refusal) return { ok: false, reason: `${refusal}: ${e.file}` };
  }
  const touched = [...new Set(t.edits.map((e) => e.file))].filter((p) => tree.has(p));
  const editOriginals = await fetchOriginals(octokit, t, touched);
  const built = buildPatch(t.edits, editOriginals);
  if (!built.ok) return { ok: false, reason: built.reason };

  const policy = checkDiff(built.patch, new Set(tree.keys()));
  if (!policy.ok) return { ok: false, reason: policy.reason };

  const modes = new Map<string, FileMode>();
  for (const f of policy.files) {
    const path = targetPath(f);
    const mode = tree.get(path);
    if (mode === undefined) modes.set(path, "100644");
    else if (mode === "100644" || mode === "100755") modes.set(path, mode);
    else return { ok: false, reason: `not a regular file (mode ${mode}): ${path}` };
  }

  const applied = applyPatches(policy.files, editOriginals);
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
