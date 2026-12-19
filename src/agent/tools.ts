import { createTool } from "@mastra/core/tools";
import type { RequestContext } from "@mastra/core/request-context";
import { z } from "zod";
import type { GitHubClient } from "../github/app.js";

/** Set by our code for each run. The model never chooses the repo or commit. */
export interface DoctorContext {
  owner: string;
  repo: string;
  sha: string;
  octokit: GitHubClient;
}

export const DOCTOR_CONTEXT_KEY = "doctor";
export const MAX_FILE_CHARS = 30_000;
export const MAX_LISTED_PATHS = 500;

const BLOCKED = [
  /(^|\/)\.env(\..*)?$/i,
  /\.pem$/i,
  /\.key$/i,
  /(^|\/)id_rsa[^/]*$/i,
  /(^|\/)\.npmrc$/i,
  /(^|\/)secrets\//i,
  /(^|\/)[^/]*credentials[^/]*$/i,
];

export class ToolRefusal extends Error {}

/** Returns why a path may not be read, or null if it is fine. */
export function pathRefusal(path: string): string | null {
  if (path.startsWith("/") || path.includes("\\") || path.split("/").includes("..")) {
    return "path must be relative to the repository root, without '..'";
  }
  if (BLOCKED.some((re) => re.test(path))) return "path refused: credential or secret file";
  return null;
}

export async function listRepoFiles(ctx: DoctorContext, prefix = ""): Promise<string[]> {
  const { data } = await ctx.octokit.request("GET /repos/{owner}/{repo}/git/trees/{tree_sha}", {
    owner: ctx.owner,
    repo: ctx.repo,
    tree_sha: ctx.sha,
    recursive: "1",
  });
  return data.tree
    .filter((e) => e.type === "blob" && typeof e.path === "string")
    .map((e) => e.path as string)
    .filter((p) => p.startsWith(prefix) && !p.startsWith("node_modules/") && pathRefusal(p) === null)
    .slice(0, MAX_LISTED_PATHS);
}

export async function readRepoFile(
  ctx: DoctorContext,
  path: string,
): Promise<{ path: string; content: string; truncated: boolean }> {
  const refusal = pathRefusal(path);
  if (refusal) throw new ToolRefusal(refusal);

  let data: unknown;
  try {
    ({ data } = await ctx.octokit.request("GET /repos/{owner}/{repo}/contents/{path}", {
      owner: ctx.owner,
      repo: ctx.repo,
      path,
      ref: ctx.sha,
      mediaType: { format: "raw" },
    }));
  } catch (error) {
    if ((error as { status?: number }).status === 404) throw new ToolRefusal(`not found at this commit: ${path}`);
    throw error;
  }
  if (Array.isArray(data)) throw new ToolRefusal(`${path} is a folder; use listFiles`);

  const text = typeof data === "string" ? data : new TextDecoder().decode(data as ArrayBuffer);
  const numbered = text
    .split("\n")
    .map((line, i) => `${i + 1}: ${line}`)
    .join("\n");
  return { path, content: numbered.slice(0, MAX_FILE_CHARS), truncated: numbered.length > MAX_FILE_CHARS };
}

function doctorContext(requestContext: RequestContext | undefined): DoctorContext {
  const ctx = requestContext?.get(DOCTOR_CONTEXT_KEY) as DoctorContext | undefined;
  if (!ctx) throw new Error("doctor context missing from request context");
  return ctx;
}

export const listFiles = createTool({
  id: "list-files",
  description: "List repository file paths at the failing commit. Optional path prefix filter, for example 'src/'.",
  inputSchema: z.object({ prefix: z.string().max(200).default("") }),
  outputSchema: z.object({ paths: z.array(z.string()) }),
  execute: async ({ prefix }, { requestContext }) => ({
    paths: await listRepoFiles(doctorContext(requestContext), prefix),
  }),
});

export const readFile = createTool({
  id: "read-file",
  description: "Read one text file at the failing commit. Returns its content with 1-based line numbers.",
  inputSchema: z.object({ path: z.string().min(1).max(300) }),
  outputSchema: z.object({
    path: z.string(),
    content: z.string(),
    truncated: z.boolean(),
    error: z.string().optional(),
  }),
  execute: async ({ path }, { requestContext }) => {
    try {
      return await readRepoFile(doctorContext(requestContext), path);
    } catch (error) {
      if (error instanceof ToolRefusal) return { path, content: "", truncated: false, error: error.message };
      throw error;
    }
  },
});
