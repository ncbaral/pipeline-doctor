import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { GitHubClient } from "../src/github/app.js";
import {
  BranchExistsError,
  openPullRequest,
  pushRepairBranch,
  REPAIR_BRANCH,
  repairBranchName,
  repairCommitMessage,
  type RepairFile,
} from "../src/github/writer.js";

function fakeGitHub(opts: { refStatus?: number } = {}) {
  const request = vi.fn(async (route: string, ...rest: [Record<string, unknown>]) => {
    void rest;
    if (route === "GET /repos/{owner}/{repo}/git/commits/{commit_sha}") return { data: { tree: { sha: "basetree" } } };
    if (route === "POST /repos/{owner}/{repo}/git/trees") return { data: { sha: "newtree" } };
    if (route === "POST /repos/{owner}/{repo}/git/commits") return { data: { sha: "c0ffee1" } };
    if (route === "POST /repos/{owner}/{repo}/git/refs") {
      if (opts.refStatus) throw Object.assign(new Error("ref error"), { status: opts.refStatus });
      return { data: {} };
    }
    throw new Error(`unexpected route ${route}`);
  });
  return { octokit: { request } as unknown as GitHubClient, request };
}

const FILES: RepairFile[] = [{ path: "src/cart.ts", content: "fixed\n", mode: "100644" }];
const push = (octokit: GitHubClient, over: Partial<Parameters<typeof pushRepairBranch>[1]> = {}) =>
  pushRepairBranch(octokit, {
    owner: "o",
    repo: "r",
    baseSha: "d365ba5",
    branch: "pipeline-doctor/99-1",
    message: repairCommitMessage(99, 1),
    files: FILES,
    ...over,
  });

describe("repair branch names", () => {
  it.each(["pipeline-doctor/1-1", "pipeline-doctor/50300103410-2"])("accepts %s", (b) => {
    expect(REPAIR_BRANCH.test(b)).toBe(true);
  });

  it.each([
    "main",
    "case-01",
    "pipeline-doctor/",
    "pipeline-doctor/99",
    "pipeline-doctor/99-3",
    "pipeline-doctor/99-0",
    "pipeline-doctor/0-1",
    "pipeline-doctor/99-1/x",
    "pipeline-doctor/abc-1",
    "pipeline-doctor/99-1 ",
    " pipeline-doctor/99-1",
    "refs/heads/pipeline-doctor/99-1",
    "x/pipeline-doctor/99-1",
    "pipeline-doctor/../main",
  ])("refuses %j", (b) => {
    expect(REPAIR_BRANCH.test(b)).toBe(false);
  });

  it("builds the branch and a neutral commit message", () => {
    expect(repairBranchName(50300103410, 1)).toBe("pipeline-doctor/50300103410-1");
    expect(() => repairBranchName(99, 3)).toThrow("invalid repair branch");
    expect(repairCommitMessage(99, 2)).toBe("Pipeline Doctor repair: run 99, attempt 2");
  });
});

describe("pushRepairBranch", () => {
  it("creates one commit on the base and a new branch for it", async () => {
    const { octokit, request } = fakeGitHub();
    await expect(push(octokit)).resolves.toBe("c0ffee1");

    expect(request.mock.calls.map((c) => c[0])).toEqual([
      "GET /repos/{owner}/{repo}/git/commits/{commit_sha}",
      "POST /repos/{owner}/{repo}/git/trees",
      "POST /repos/{owner}/{repo}/git/commits",
      "POST /repos/{owner}/{repo}/git/refs",
    ]);
    expect(request.mock.calls[1]?.[1]).toEqual({
      owner: "o",
      repo: "r",
      base_tree: "basetree",
      tree: [{ path: "src/cart.ts", mode: "100644", type: "blob", content: "fixed\n" }],
    });
    expect(request.mock.calls[2]?.[1]).toEqual({
      owner: "o",
      repo: "r",
      message: "Pipeline Doctor repair: run 99, attempt 1",
      tree: "newtree",
      parents: ["d365ba5"],
    });
    expect(request.mock.calls[3]?.[1]).toEqual({
      owner: "o",
      repo: "r",
      ref: "refs/heads/pipeline-doctor/99-1",
      sha: "c0ffee1",
    });
  });

  it("keeps an executable mode", async () => {
    const { octokit, request } = fakeGitHub();
    await push(octokit, { files: [{ path: "src/run.js", content: "x\n", mode: "100755" }] });
    expect(request.mock.calls[1]?.[1]).toMatchObject({ tree: [{ mode: "100755" }] });
  });

  it.each(["main", "case-01", "pipeline-doctor/99-3", "feature/x"])("writes nothing for branch %s", async (branch) => {
    const { octokit, request } = fakeGitHub();
    await expect(push(octokit, { branch })).rejects.toThrow("refusing to write to non-repair branch");
    expect(request).not.toHaveBeenCalled();
  });

  it("writes nothing for a symlink or submodule mode", async () => {
    const { octokit, request } = fakeGitHub();
    const files = [{ path: "src/link.ts", content: "x", mode: "120000" }] as unknown as RepairFile[];
    await expect(push(octokit, { files })).rejects.toThrow("refusing file mode 120000");
    expect(request).not.toHaveBeenCalled();
  });

  it("writes nothing without files or with a bad base sha", async () => {
    const { octokit, request } = fakeGitHub();
    await expect(push(octokit, { files: [] })).rejects.toThrow("no files");
    await expect(push(octokit, { baseSha: "main" })).rejects.toThrow("invalid base sha");
    expect(request).not.toHaveBeenCalled();
  });

  it("fails without overwriting when the branch exists", async () => {
    const { octokit, request } = fakeGitHub({ refStatus: 422 });
    await expect(push(octokit)).rejects.toBeInstanceOf(BranchExistsError);
    expect(request.mock.calls.map((c) => c[0])).not.toContain("PATCH /repos/{owner}/{repo}/git/refs/{ref}");
  });

  it("passes other GitHub errors through", async () => {
    const { octokit } = fakeGitHub({ refStatus: 500 });
    await expect(push(octokit)).rejects.toMatchObject({ status: 500 });
  });
});

describe("openPullRequest", () => {
  function fakePulls(opts: { status?: number; existing?: unknown[] } = {}) {
    const request = vi.fn(async (route: string, ...rest: [Record<string, unknown>]) => {
      void rest;
      if (route === "POST /repos/{owner}/{repo}/pulls") {
        if (opts.status) throw Object.assign(new Error("pr error"), { status: opts.status });
        return { data: { html_url: "https://github.com/o/r/pull/7", number: 7 } };
      }
      if (route === "GET /repos/{owner}/{repo}/pulls") return { data: opts.existing ?? [] };
      throw new Error(`unexpected route ${route}`);
    });
    return { octokit: { request } as unknown as GitHubClient, request };
  }
  const pr = (octokit: GitHubClient, over: Partial<Parameters<typeof openPullRequest>[1]> = {}) =>
    openPullRequest(octokit, { owner: "o", repo: "r", head: "pipeline-doctor/99-1", base: "case-01", title: "t", body: "b", ...over });

  it("opens a PR from the repair branch into the run's branch", async () => {
    const { octokit, request } = fakePulls();
    await expect(pr(octokit)).resolves.toEqual({ url: "https://github.com/o/r/pull/7", number: 7, existing: false });
    expect(request).toHaveBeenCalledWith("POST /repos/{owner}/{repo}/pulls", {
      owner: "o",
      repo: "r",
      head: "pipeline-doctor/99-1",
      base: "case-01",
      title: "t",
      body: "b",
    });
  });

  it("reuses the open PR when one already exists for the branch", async () => {
    const { octokit, request } = fakePulls({ status: 422, existing: [{ html_url: "https://github.com/o/r/pull/3", number: 3 }] });
    await expect(pr(octokit)).resolves.toEqual({ url: "https://github.com/o/r/pull/3", number: 3, existing: true });
    expect(request).toHaveBeenCalledWith("GET /repos/{owner}/{repo}/pulls", {
      owner: "o",
      repo: "r",
      head: "o:pipeline-doctor/99-1",
      state: "open",
      per_page: 1,
    });
  });

  it("passes a 422 through when no open PR exists", async () => {
    const { octokit } = fakePulls({ status: 422 });
    await expect(pr(octokit)).rejects.toMatchObject({ status: 422 });
  });

  it.each([
    ["head", "main"],
    ["head", "case-01"],
    ["head", "feature/x"],
    ["base", "pipeline-doctor/99-2"],
    ["base", "case 01"],
    ["base", "../main"],
    ["base", ""],
  ])("refuses %s %j and calls nothing", async (field, value) => {
    const { octokit, request } = fakePulls();
    await expect(pr(octokit, { [field]: value })).rejects.toThrow(/refusing a PR/);
    expect(request).not.toHaveBeenCalled();
  });
});

describe("write calls in src/", () => {
  const files = (readdirSync("src", { recursive: true }) as string[])
    .filter((f) => f.endsWith(".ts"))
    .map((f) => ({ path: join("src", f).replaceAll("\\", "/"), text: readFileSync(join("src", f), "utf8") }));
  const WRITER = "src/github/writer.ts";
  const WRITER_ROUTES = [
    "POST /repos/{owner}/{repo}/git/trees",
    "POST /repos/{owner}/{repo}/git/commits",
    "POST /repos/{owner}/{repo}/git/refs",
    "POST /repos/{owner}/{repo}/pulls",
  ];

  it("finds the source files", () => {
    expect(files.map((f) => f.path)).toContain(WRITER);
  });

  it("calls GitHub only with literal routes", () => {
    for (const f of files) {
      const calls = f.text.match(/\.request\(\s*[^"\s]/g) ?? [];
      expect(calls, f.path).toEqual([]);
    }
  });

  it("uses no Octokit REST or GraphQL helpers", () => {
    for (const f of files) expect(f.text, f.path).not.toMatch(/\.(rest|graphql|paginate)\b/);
  });

  it("only reads, except the writer's four create calls", () => {
    for (const f of files) {
      const routes = [...f.text.matchAll(/\.request\(\s*"([A-Z]+) ([^"]+)"/g)].map((m) => `${m[1]} ${m[2]}`);
      const writes = routes.filter((r) => !r.startsWith("GET "));
      if (f.path === WRITER) expect(writes.sort(), f.path).toEqual([...WRITER_ROUTES].sort());
      else expect(writes, f.path).toEqual([]);
    }
  });

  it("never merges, deletes, force-pushes or touches workflows", () => {
    for (const f of files) {
      expect(f.text, f.path).not.toMatch(/\/merges?\b|\bDELETE \/|\bforce\s*:|\/dispatches|\/actions\/workflows/);
    }
  });
});
