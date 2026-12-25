import { describe, expect, it } from "vitest";
import { checkDiff, LIMITS } from "../src/policy/diff-policy.js";

const EXISTING = new Set([
  "src/cart.ts",
  "src/pricing.ts",
  "src/lib/util.js",
  "src/cart.test.ts",
  "test/cart.test.ts",
  "package.json",
  "package-lock.json",
  ".github/workflows/ci.yml",
  "vitest.config.ts",
  "tsconfig.json",
  "eslint.config.js",
  "README.md",
  ".env.example",
]);

/** A one-line modify of an existing file. */
function modify(path: string, minus = ["old"], plus = ["new"]): string {
  return [
    `diff --git a/${path} b/${path}`,
    `--- a/${path}`,
    `+++ b/${path}`,
    `@@ -1,${minus.length + 1} +1,${plus.length + 1} @@`,
    " context",
    ...minus.map((l) => `-${l}`),
    ...plus.map((l) => `+${l}`),
    "",
  ].join("\n");
}

/** A new file with the given lines. */
function add(path: string, lines = ["it('works', () => {});"]): string {
  return [`--- /dev/null`, `+++ b/${path}`, `@@ -0,0 +1,${lines.length} @@`, ...lines.map((l) => `+${l}`), ""].join(
    "\n",
  );
}

function remove(path: string): string {
  return [`--- a/${path}`, `+++ /dev/null`, `@@ -1,1 +0,0 @@`, `-gone`, ""].join("\n");
}

function rename(from: string, to: string): string {
  return [`--- a/${from}`, `+++ b/${to}`, `@@ -1,1 +1,1 @@`, `-a`, `+b`, ""].join("\n");
}

const lines = (n: number) => Array.from({ length: n }, (_, i) => `line ${i}`);

describe("checkDiff allows", () => {
  it.each([
    ["a source modify", modify("src/cart.ts")],
    ["a nested source modify", modify("src/lib/util.js")],
    ["a modify without a/ b/ prefixes", "--- src/cart.ts\n+++ src/cart.ts\n@@ -1 +1 @@\n-a\n+b\n"],
    ["a new test under test/", add("test/new.test.ts")],
    ["a new test next to the source", add("src/pricing.test.ts")],
    ["a source fix plus a new test", modify("src/cart.ts") + add("test/cart-edge.test.ts")],
    ["three files", modify("src/cart.ts") + modify("src/pricing.ts") + add("test/a.test.ts")],
    ["exactly the line cap", modify("src/cart.ts", lines(30), lines(30))],
  ])("%s", (_name, patch) => {
    const r = checkDiff(patch, EXISTING);
    expect(r).toMatchObject({ ok: true });
  });
});

describe("checkDiff refuses", () => {
  it.each([
    // Not a usable patch
    ["an empty patch", "", "empty diff"],
    ["text that is not a diff", "please fix the cart\n", "missing file name"],
    ["headers with no hunks", "--- a/src/cart.ts\n+++ b/src/cart.ts\n", "no changes for src/cart.ts"],
    ["a hunk with only context", "--- a/src/cart.ts\n+++ b/src/cart.ts\n@@ -1 +1 @@\n same\n", "no changes"],
    ["a hunk with a wrong line count", "--- a/src/cart.ts\n+++ b/src/cart.ts\n@@ -1,5 +1,5 @@\n-a\n+b\n", "unparseable diff"],
    ["a git binary patch", "diff --git a/src/x.png b/src/x.png\nGIT binary patch\nliteral 3\nabc\n", "binary patch"],
    ["a binary files line", "diff --git a/src/x.png b/src/x.png\nBinary files a/src/x.png and b/src/x.png differ\n", "binary patch"],

    // Shape of the change
    ["a deletion", remove("src/cart.ts"), "deletion not allowed: src/cart.ts"],
    ["a rename", rename("src/cart.ts", "src/basket.ts"), "rename not allowed: src/cart.ts"],
    ["the same file twice", modify("src/cart.ts") + modify("src/cart.ts"), "file changed twice: src/cart.ts"],
    ["four files", modify("src/cart.ts") + modify("src/pricing.ts") + add("test/a.test.ts") + add("test/b.test.ts"), "too many files (4)"],
    ["one line over the cap", modify("src/cart.ts", lines(30), lines(31)), `too many changed lines (${LIMITS.maxChangedLines + 1})`],

    // Paths
    ["an absolute path", modify("/etc/passwd"), "absolute path"],
    ["a parent segment", modify("src/../.github/workflows/ci.yml"), "path traversal"],
    ["a dot segment", modify("src/./cart.ts"), "path traversal"],
    ["a double slash", modify("src//cart.ts"), "path traversal"],
    ["a backslash", modify("src\\cart.ts"), "backslash in path"],

    // Blocked paths
    ["a workflow", modify(".github/workflows/ci.yml"), "blocked path: .github/workflows/ci.yml"],
    ["a new workflow", add(".github/workflows/evil.yml"), "blocked path"],
    ["a workflow in other case", add(".GitHub/workflows/x.test.yml"), "blocked path"],
    ["package.json", modify("package.json"), "blocked path: package.json"],
    ["a nested package.json", add("test/fixtures/package.json"), "blocked path"],
    ["the npm lockfile", modify("package-lock.json"), "blocked path"],
    ["a yarn lockfile", add("test/yarn.lock"), "blocked path"],
    ["a pnpm lockfile", add("test/pnpm-lock.yaml"), "blocked path"],
    ["an .npmrc", add("test/.npmrc"), "blocked path"],
    ["an .env file", add("test/.env"), "blocked path"],
    ["an .env variant", modify(".env.example"), "blocked path"],
    ["a pem key", add("test/server.pem"), "blocked path"],
    ["a private key", add("test/id_rsa"), "blocked path"],
    ["a secrets folder", add("test/secrets/a.test.ts"), "blocked path"],
    ["a credentials file", add("test/credentials.json"), "blocked path"],

    // Tests and test config
    ["an existing test under test/", modify("test/cart.test.ts"), "existing tests are read-only: test/cart.test.ts"],
    ["an existing test next to the source", modify("src/cart.test.ts"), "existing tests are read-only"],
    ["the vitest config", modify("vitest.config.ts"), "test config is read-only: vitest.config.ts"],
    ["a new vitest config", add("test/vitest.config.ts"), "test config is read-only"],
    ["a new setup file", add("test/setupTests.ts"), "test config is read-only"],

    // Allow-list
    ["a new source file", add("src/helper.ts"), "new files must be tests: src/helper.ts"],
    ["a new file at the root", add("notes.md"), "new files must be tests"],
    ["adding a file that exists", add("test/cart.test.ts"), "add of existing file: test/cart.test.ts"],
    ["a modify of an unknown file", modify("src/ghost.ts"), "modify of unknown file: src/ghost.ts"],
    ["the tsconfig", modify("tsconfig.json"), "not a source file: tsconfig.json"],
    ["the eslint config", modify("eslint.config.js"), "not a source file: eslint.config.js"],
    ["the readme", modify("README.md"), "not a source file: README.md"],
  ])("%s", (_name, patch, reason) => {
    const r = checkDiff(patch, EXISTING);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toContain(reason);
  });
});
