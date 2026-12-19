import { describe, expect, it, vi } from "vitest";
import { RequestContext } from "@mastra/core/request-context";
import type { GitHubClient } from "../src/github/app.js";
import {
  DOCTOR_CONTEXT_KEY,
  MAX_FILE_CHARS,
  type DoctorContext,
  listRepoFiles,
  pathRefusal,
  readFile,
  readRepoFile,
} from "../src/agent/tools.js";

function fakeContext(files: Record<string, string>) {
  const request = vi.fn(async (route: string, params: Record<string, unknown>) => {
    if (route.includes("/git/trees/")) {
      return {
        data: {
          tree: [
            ...Object.keys(files).map((path) => ({ path, type: "blob" })),
            { path: "src", type: "tree" },
            { path: "node_modules/x/index.js", type: "blob" },
            { path: ".env", type: "blob" },
            { path: "secrets/app.pem", type: "blob" },
          ],
        },
      };
    }
    if (route.includes("/contents/")) {
      const content = files[params.path as string];
      if (content === undefined) throw Object.assign(new Error("Not Found"), { status: 404 });
      return { data: content };
    }
    throw new Error(`unexpected route ${route}`);
  });
  const ctx: DoctorContext = { owner: "o", repo: "r", sha: "abc123", octokit: { request } as unknown as GitHubClient };
  return { ctx, request };
}

describe("pathRefusal", () => {
  it.each([
    "../etc/passwd",
    "src/../../x",
    "/etc/passwd",
    "src\\cart.ts",
    ".env",
    ".env.local",
    "config/.env.production",
    "secrets/key.pem",
    "deploy/server.key",
    "id_rsa",
    ".npmrc",
    "aws-credentials.json",
  ])("refuses %s", (path) => {
    expect(pathRefusal(path)).not.toBeNull();
  });

  it.each(["src/cart.ts", "test/cart.test.ts", "package.json", "src/environment.ts", "docs/keys.md"])("allows %s", (path) => {
    expect(pathRefusal(path)).toBeNull();
  });
});

describe("listRepoFiles", () => {
  it("lists files at the run's commit, hiding node_modules and blocked files", async () => {
    const { ctx, request } = fakeContext({ "src/cart.ts": "", "test/cart.test.ts": "" });
    expect(await listRepoFiles(ctx)).toEqual(["src/cart.ts", "test/cart.test.ts"]);
    expect(request).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ tree_sha: "abc123" }));
  });

  it("applies the prefix", async () => {
    const { ctx } = fakeContext({ "src/cart.ts": "", "test/cart.test.ts": "" });
    expect(await listRepoFiles(ctx, "src/")).toEqual(["src/cart.ts"]);
  });
});

describe("readRepoFile", () => {
  it("reads at the run's commit with line numbers", async () => {
    const { ctx, request } = fakeContext({ "src/a.ts": "one\ntwo" });
    const out = await readRepoFile(ctx, "src/a.ts");
    expect(out).toEqual({ path: "src/a.ts", content: "1: one\n2: two", truncated: false });
    expect(request).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ ref: "abc123" }));
  });

  it("refuses a blocked path without calling GitHub", async () => {
    const { ctx, request } = fakeContext({ ".env": "SECRET=1" });
    await expect(readRepoFile(ctx, ".env")).rejects.toThrow("credential or secret file");
    expect(request).not.toHaveBeenCalled();
  });

  it("cuts long files and says so", async () => {
    const { ctx } = fakeContext({ "big.ts": "x".repeat(MAX_FILE_CHARS * 2) });
    const out = await readRepoFile(ctx, "big.ts");
    expect(out.content.length).toBe(MAX_FILE_CHARS);
    expect(out.truncated).toBe(true);
  });
});

describe("readFile tool", () => {
  it("uses the repo and commit from the request context and reports refusals to the model", async () => {
    const { ctx, request } = fakeContext({ "src/a.ts": "ok" });
    const requestContext = new RequestContext();
    requestContext.set(DOCTOR_CONTEXT_KEY, ctx);

    const ok = await readFile.execute!({ path: "src/a.ts" }, { requestContext } as never);
    expect(ok).toMatchObject({ content: "1: ok" });
    expect(request).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ owner: "o", repo: "r", ref: "abc123" }));

    const refused = await readFile.execute!({ path: "../other" }, { requestContext } as never);
    expect(refused).toMatchObject({ error: expect.stringContaining("relative") });

    const missing = await readFile.execute!({ path: "src/missing.ts" }, { requestContext } as never);
    expect(missing).toMatchObject({ error: expect.stringContaining("not found") });
  });
});
