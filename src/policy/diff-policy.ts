import { parsePatch, type StructuredPatch } from "diff";
import picomatch from "picomatch";

// The diff policy is the safety boundary for agent patches. It is an
// allow-list: a patch may only modify existing source files under src/ and
// add new test files. The blocked list below is a second layer on top.

const BLOCKED = picomatch(
  [
    ".github/**",
    "**/package.json",
    "**/package-lock.json",
    "**/npm-shrinkwrap.json",
    "**/pnpm-lock.yaml",
    "**/yarn.lock",
    "**/bun.lock",
    "**/bun.lockb",
    "**/.npmrc",
    "**/.yarnrc*",
    "**/.env",
    "**/.env.*",
    "**/*.pem",
    "**/*.key",
    "**/*.p12",
    "**/*.pfx",
    "**/id_rsa*",
    "**/id_ed25519*",
    "**/secrets/**",
    "**/credentials*",
  ],
  { dot: true, nocase: true },
);
const TEST_FILE = picomatch(["**/*.test.*", "**/*.spec.*", "**/__tests__/**", "test/**", "tests/**"], {
  dot: true,
});
const TEST_CONFIG = picomatch(
  ["**/jest.config.*", "**/vitest.config.*", "**/vitest.workspace.*", "**/vitest.setup.*", "**/setupTests.*"],
  { dot: true, nocase: true },
);
const SOURCE = picomatch(["src/**/*.{ts,tsx,js,jsx,mjs,cjs,mts,cts}"]);

export const LIMITS = { maxFiles: 3, maxChangedLines: 60 };

export type PolicyResult = { ok: true; files: StructuredPatch[] } | { ok: false; reason: string };

const DEV_NULL = "/dev/null";

/** Strips the a/ or b/ prefix git puts on paths. /dev/null is kept as is. */
function clean(p: string | undefined): string {
  const s = (p ?? "").trim();
  return s === DEV_NULL ? s : s.replace(/^[ab]\//, "");
}

/** Returns a reason when a path is not a plain relative repo path. */
function badPath(path: string): string | null {
  if (path === "") return "missing file name";
  if (path.startsWith("/")) return `absolute path: ${path}`;
  if (path.includes("\\")) return `backslash in path: ${path}`;
  if (path.split("/").some((seg) => seg === ".." || seg === "." || seg === "")) return `path traversal: ${path}`;
  return null;
}

function changedLines(f: StructuredPatch): number {
  let n = 0;
  for (const h of f.hunks) n += h.lines.filter((l) => l.startsWith("+") || l.startsWith("-")).length;
  return n;
}

/**
 * Decides whether an agent patch may be applied. `existingPaths` holds every
 * file path in the repo at the commit under repair.
 */
export function checkDiff(patch: string, existingPaths: ReadonlySet<string>): PolicyResult {
  if (/^GIT binary patch$/m.test(patch) || /^Binary files .* differ$/m.test(patch)) {
    return { ok: false, reason: "binary patch not allowed" };
  }

  let files: StructuredPatch[];
  try {
    files = parsePatch(patch);
  } catch {
    return { ok: false, reason: "unparseable diff" };
  }
  if (files.length === 0) return { ok: false, reason: "empty diff" };
  if (files.length > LIMITS.maxFiles) return { ok: false, reason: `too many files (${files.length})` };

  const seen = new Set<string>();
  let changed = 0;
  for (const f of files) {
    const oldPath = clean(f.oldFileName);
    const newPath = clean(f.newFileName);
    const isAdd = oldPath === DEV_NULL;
    const isDelete = newPath === DEV_NULL;

    if (isAdd && isDelete) return { ok: false, reason: "missing file name" };
    if (isDelete) return { ok: false, reason: `deletion not allowed: ${oldPath}` };
    if (!isAdd && oldPath !== newPath) return { ok: false, reason: `rename not allowed: ${oldPath}` };

    const path = isAdd ? newPath : oldPath;
    const bad = badPath(path);
    if (bad) return { ok: false, reason: bad };
    if (seen.has(path)) return { ok: false, reason: `file changed twice: ${path}` };
    seen.add(path);

    if (BLOCKED(path)) return { ok: false, reason: `blocked path: ${path}` };
    if (TEST_CONFIG(path)) return { ok: false, reason: `test config is read-only: ${path}` };

    if (isAdd) {
      if (existingPaths.has(path)) return { ok: false, reason: `add of existing file: ${path}` };
      if (!TEST_FILE(path)) return { ok: false, reason: `new files must be tests: ${path}` };
    } else {
      if (!existingPaths.has(path)) return { ok: false, reason: `modify of unknown file: ${path}` };
      if (TEST_FILE(path)) return { ok: false, reason: `existing tests are read-only: ${path}` };
      if (!SOURCE(path)) return { ok: false, reason: `not a source file: ${path}` };
    }

    const n = changedLines(f);
    if (n === 0) return { ok: false, reason: `no changes for ${path}` };
    changed += n;
  }
  if (changed > LIMITS.maxChangedLines) return { ok: false, reason: `too many changed lines (${changed})` };
  return { ok: true, files };
}
