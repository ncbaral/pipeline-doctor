import type { GitHubClient } from "./app.js";

/** Every file in the repo at `sha`, with its git mode (100644, 100755, 120000 for a symlink, 160000 for a submodule). */
export async function readTree(
  octokit: GitHubClient,
  target: { owner: string; repo: string; sha: string },
): Promise<Map<string, string>> {
  const { data } = await octokit.request("GET /repos/{owner}/{repo}/git/trees/{tree_sha}", {
    owner: target.owner,
    repo: target.repo,
    tree_sha: target.sha,
    recursive: "1",
  });
  if (data.truncated) throw new Error("repository tree is too large to list in full");
  const files = new Map<string, string>();
  for (const e of data.tree) {
    if (typeof e.path === "string" && typeof e.mode === "string" && (e.type === "blob" || e.type === "commit")) {
      files.set(e.path, e.mode);
    }
  }
  return files;
}
