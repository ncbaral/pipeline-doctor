import { applyPatch, type StructuredPatch } from "diff";
import type { GitHubClient } from "../github/app.js";

export interface FileChange {
  path: string;
  content: string;
}

export type ApplyResult = { ok: true; changes: FileChange[] } | { ok: false; reason: string };

/** Original file text by path. A path that is missing (or null) is a new file. */
export type Originals = ReadonlyMap<string, string | null>;

const DEV_NULL = "/dev/null";
const clean = (p: string | undefined) => (p ?? "").trim().replace(/^[ab]\//, "");

/** The repo path a file patch targets: the new name for an add, else the old name. */
export function targetPath(f: StructuredPatch): string {
  return (f.oldFileName ?? "").trim() === DEV_NULL ? clean(f.newFileName) : clean(f.oldFileName);
}

/**
 * Applies file patches that already passed `checkDiff`. Context must match
 * exactly (no fuzz). It is all or nothing: if any file fails, no changes are
 * returned.
 */
export function applyPatches(files: readonly StructuredPatch[], originals: Originals): ApplyResult {
  const changes: FileChange[] = [];
  for (const f of files) {
    const path = targetPath(f);
    const isAdd = (f.oldFileName ?? "").trim() === DEV_NULL;
    const original = originals.get(path) ?? null;

    if (isAdd && original !== null) return { ok: false, reason: `add of existing file: ${path}` };
    if (!isAdd && original === null) return { ok: false, reason: `original not found: ${path}` };

    const result = applyPatch(original ?? "", f, { fuzzFactor: 0, autoConvertLineEndings: true });
    if (result === false) return { ok: false, reason: `patch does not apply: ${path}` };
    changes.push({ path, content: result });
  }
  return { ok: true, changes };
}

/**
 * Reads the raw text of each existing file at `sha`. Unlike the agent's
 * readFile tool, this neither numbers lines nor truncates.
 */
export async function fetchOriginals(
  octokit: GitHubClient,
  target: { owner: string; repo: string; sha: string },
  paths: readonly string[],
): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (const path of paths) {
    const { data }: { data: unknown } = await octokit.request("GET /repos/{owner}/{repo}/contents/{path}", {
      owner: target.owner,
      repo: target.repo,
      path,
      ref: target.sha,
      mediaType: { format: "raw" },
    });
    if (Array.isArray(data)) throw new Error(`${path} is a folder`);
    out.set(path, typeof data === "string" ? data : new TextDecoder().decode(data as ArrayBuffer));
  }
  return out;
}
