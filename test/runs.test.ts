import { describe, expect, it, vi } from "vitest";
import type { GitHubClient } from "../src/github/app.js";
import { loadRun } from "../src/github/runs.js";

function fakeClient(log: unknown = "line 1\nError: boom\n") {
  const request = vi.fn(async (route: string, params: Record<string, unknown>) => {
    if (route === "GET /repos/{owner}/{repo}/actions/runs/{run_id}") {
      return { data: { run_attempt: 2, head_sha: "abc123", head_branch: "case-01", name: "CI" } };
    }
    if (route.endsWith("/attempts/{attempt_number}/jobs")) {
      return {
        data: {
          jobs: [
            {
              id: 11,
              name: "test",
              conclusion: "failure",
              steps: [
                { name: "Run npm run lint", conclusion: "success" },
                { name: "Run npm test", conclusion: "failure" },
              ],
            },
            { id: 12, name: "other", conclusion: "success", steps: [] },
          ],
        },
      };
    }
    if (route === "GET /repos/{owner}/{repo}/actions/jobs/{job_id}/logs") {
      return { data: params.job_id === 11 ? log : "" };
    }
    throw new Error(`unexpected route ${route}`);
  });
  return { client: { request } as unknown as GitHubClient, request };
}

describe("loadRun", () => {
  it("keeps only failed jobs, with failed steps and the log", async () => {
    const { client } = fakeClient();
    const bundle = await loadRun(client, "o", "r", 99);
    expect(bundle).toMatchObject({ runId: 99, attempt: 2, headSha: "abc123", headBranch: "case-01" });
    expect(bundle.failedJobs).toEqual([
      { id: 11, name: "test", failedSteps: ["Run npm test"], log: "line 1\nError: boom\n" },
    ]);
  });

  it("loads the attempt it is given", async () => {
    const { client, request } = fakeClient();
    const bundle = await loadRun(client, "o", "r", 99, 1);
    expect(bundle.attempt).toBe(1);
    expect(request).toHaveBeenCalledWith(
      expect.stringContaining("/attempts/"),
      expect.objectContaining({ attempt_number: 1 }),
    );
  });

  it("decodes a log that arrives as bytes", async () => {
    const { client } = fakeClient(new TextEncoder().encode("from bytes").buffer);
    const bundle = await loadRun(client, "o", "r", 99);
    expect(bundle.failedJobs[0]?.log).toBe("from bytes");
  });
});
