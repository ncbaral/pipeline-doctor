import { describe, expect, it, vi } from "vitest";
import { parsePatch } from "diff";
import type { GitHubClient } from "../src/github/app.js";
import { applyPatches, fetchOriginals, targetPath } from "../src/policy/apply.js";
import { checkDiff } from "../src/policy/diff-policy.js";

const CART = [
  "export function total(items: number[]) {",
  "  let sum = 0;",
  "  for (let i = 0; i <= items.length; i++) sum += items[i];",
  "  return sum;",
  "}",
  "",
].join("\n");

const FIX = [
  "--- a/src/cart.ts",
  "+++ b/src/cart.ts",
  "@@ -1,5 +1,5 @@",
  " export function total(items: number[]) {",
  "   let sum = 0;",
  "-  for (let i = 0; i <= items.length; i++) sum += items[i];",
  "+  for (let i = 0; i < items.length; i++) sum += items[i];",
  "   return sum;",
  " }",
  "",
].join("\n");

const NEW_TEST = [
  "--- /dev/null",
  "+++ b/test/cart-edge.test.ts",
  "@@ -0,0 +1,2 @@",
  "+import { total } from '../src/cart';",
  "+it('sums', () => expect(total([1])).toBe(1));",
  "",
].join("\n");

const originals = (o: Record<string, string>) => new Map(Object.entries(o));

describe("applyPatches", () => {
  it("applies a clean source fix", () => {
    const r = applyPatches(parsePatch(FIX), originals({ "src/cart.ts": CART }));
    expect(r).toEqual({ ok: true, changes: [{ path: "src/cart.ts", content: CART.replace("<=", "<") }] });
  });

  it("creates a new test file", () => {
    const r = applyPatches(parsePatch(NEW_TEST), originals({}));
    expect(r).toEqual({
      ok: true,
      changes: [
        {
          path: "test/cart-edge.test.ts",
          content: "import { total } from '../src/cart';\nit('sums', () => expect(total([1])).toBe(1));\n",
        },
      ],
    });
  });

  it("applies a fix and a new test together", () => {
    const r = applyPatches(parsePatch(FIX + NEW_TEST), originals({ "src/cart.ts": CART }));
    expect(r.ok && r.changes.map((c) => c.path)).toEqual(["src/cart.ts", "test/cart-edge.test.ts"]);
  });

  it("applies at an offset when the context matches exactly", () => {
    const shifted = "// header\n// more\n" + CART;
    const r = applyPatches(parsePatch(FIX), originals({ "src/cart.ts": shifted }));
    expect(r).toEqual({ ok: true, changes: [{ path: "src/cart.ts", content: shifted.replace("<=", "<") }] });
  });

  it("fails when a context line does not match (no fuzz)", () => {
    const drifted = CART.replace("let sum = 0;", "let sum = 0; // running total");
    expect(applyPatches(parsePatch(FIX), originals({ "src/cart.ts": drifted }))).toEqual({
      ok: false,
      reason: "patch does not apply: src/cart.ts",
    });
  });

  it("fails when the removed line is not in the file", () => {
    const fixed = CART.replace("<=", "<");
    expect(applyPatches(parsePatch(FIX), originals({ "src/cart.ts": fixed }))).toMatchObject({ ok: false });
  });

  it("returns nothing when one file of several fails", () => {
    const other = FIX.replaceAll("src/cart.ts", "src/pricing.ts");
    const r = applyPatches(
      parsePatch(FIX + other),
      originals({ "src/cart.ts": CART, "src/pricing.ts": "unrelated\n" }),
    );
    expect(r).toEqual({ ok: false, reason: "patch does not apply: src/pricing.ts" });
  });

  it("fails when the original is missing", () => {
    expect(applyPatches(parsePatch(FIX), originals({}))).toEqual({
      ok: false,
      reason: "original not found: src/cart.ts",
    });
  });

  it("fails when a new file already exists", () => {
    const r = applyPatches(parsePatch(NEW_TEST), originals({ "test/cart-edge.test.ts": "x\n" }));
    expect(r).toEqual({ ok: false, reason: "add of existing file: test/cart-edge.test.ts" });
  });

  it("keeps CRLF line endings when the patch uses LF", () => {
    const crlf = CART.replaceAll("\n", "\r\n");
    const r = applyPatches(parsePatch(FIX), originals({ "src/cart.ts": crlf }));
    expect(r).toEqual({ ok: true, changes: [{ path: "src/cart.ts", content: crlf.replace("<=", "<") }] });
  });

  it("keeps a missing final newline", () => {
    const noEol = CART.slice(0, -1);
    const patch = FIX.replace(/ }\n$/, " }\n\\ No newline at end of file\n");
    const r = applyPatches(parsePatch(patch), originals({ "src/cart.ts": noEol }));
    expect(r).toEqual({ ok: true, changes: [{ path: "src/cart.ts", content: noEol.replace("<=", "<") }] });
  });

  it("works on the files checkDiff returns", () => {
    const policy = checkDiff(FIX, new Set(["src/cart.ts"]));
    if (!policy.ok) throw new Error(policy.reason);
    expect(policy.files.map(targetPath)).toEqual(["src/cart.ts"]);
    expect(applyPatches(policy.files, originals({ "src/cart.ts": CART })).ok).toBe(true);
  });
});

describe("fetchOriginals", () => {
  function fakeOctokit(files: Record<string, string | string[]>) {
    const request = vi.fn(async (_route: string, params: Record<string, unknown>) => {
      const data = files[params.path as string];
      if (data === undefined) throw Object.assign(new Error("Not Found"), { status: 404 });
      return { data };
    });
    return { octokit: { request } as unknown as GitHubClient, request };
  }

  it("reads raw text at the commit", async () => {
    const { octokit, request } = fakeOctokit({ "src/cart.ts": CART });
    const got = await fetchOriginals(octokit, { owner: "o", repo: "r", sha: "abc" }, ["src/cart.ts"]);
    expect(got.get("src/cart.ts")).toBe(CART);
    expect(request).toHaveBeenCalledWith("GET /repos/{owner}/{repo}/contents/{path}", {
      owner: "o",
      repo: "r",
      path: "src/cart.ts",
      ref: "abc",
      mediaType: { format: "raw" },
    });
  });

  it("does not truncate or number long files", async () => {
    const big = "x\n".repeat(50_000);
    const { octokit } = fakeOctokit({ "src/big.ts": big });
    const got = await fetchOriginals(octokit, { owner: "o", repo: "r", sha: "abc" }, ["src/big.ts"]);
    expect(got.get("src/big.ts")).toBe(big);
  });

  it("refuses a folder", async () => {
    const { octokit } = fakeOctokit({ src: ["a"] });
    await expect(fetchOriginals(octokit, { owner: "o", repo: "r", sha: "abc" }, ["src"])).rejects.toThrow(
      "is a folder",
    );
  });

  it("passes a 404 through", async () => {
    const { octokit } = fakeOctokit({});
    await expect(fetchOriginals(octokit, { owner: "o", repo: "r", sha: "abc" }, ["src/x.ts"])).rejects.toMatchObject({
      status: 404,
    });
  });
});
